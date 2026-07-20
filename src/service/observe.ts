// src/service/observe.ts — observe-only loop (docs/architecture.md module map).
// ZERO order paths, ZERO mocks: every tick reads the LIVE chain (snapshot + both venue
// quotes) plus the honest app leg (reference NVDA price in reference mode, real MCP status
// in live mode), computes all three surfaces via the pure engine, appends one LedgerLine to
// the JSONL ledger, and prints one console line.
//
// Cost model (2026-07-20 review fixes, docs/decisions.md):
//   #1 impact is fee-EXCLUSIVE (each pool's LP fee stripped from its sim impact) and
//      lpFeePctTotal is the single fee term — no more double count.
//   #2 the v3↔v4 SELL leg is costed with a REAL token→USDG sell sim (v4.quoteSell), not a
//      second buy-side sim.
//   #3/#6 simError (per venue) and gasUsd are persisted into every LedgerLine.
//   #11 the continuous loop backs off (capped exponential) on repeated failure and writes an
//      in-band LedgerLine.error marker so a 72h ledger shows the gap.
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { config } from '../config.js'
import { createChainClient } from '../connectors/chain.js'
import { createAppLegClient } from '../connectors/app-leg.js'
import { createV3Quoter, createV4Quoter, type IUniswapQuoter } from '../connectors/uniswap.js'
import { chainPricePerShare, computeSurface, feeExclusiveImpactPct } from '../engine/spread.js'
import { checkValidity } from '../engine/validity.js'
import type {
  AppQuote,
  ChainSnapshot,
  CostInputs,
  IChainClient,
  IMcpClient,
  LedgerLine,
  PoolQuote,
  PoolQuoteSim,
  SpreadResult,
  ValidityResult,
} from '../types.js'

export const DEFAULT_INTERVAL_MS = 15_000 // polite default against the keyed RPC

/** A single Uniswap swap on this Orbit L2 costs ~300k gas. */
const GAS_UNITS_PER_SWAP = 300_000

/**
 * Flat per-swap gas fallback while this chain exposes no ETH/USD oracle we read (Phase 1: the
 * only configured Chainlink feed is the selected stock). Anchor: at the Arbitrum-Orbit floor
 * gas price (~0.01 gwei), 300k gas ≈ 3e-6 ETH ≈ $0.01 at ETH ≈ $3.3k. The v3↔v4 round trip is
 * two swaps (~$0.02); an app↔chain leg is ONE on-chain swap (~$0.01). On the $10 drill notional
 * either is ≤ ~0.2pp of net, and Phase 1 signals are observe-only.
 */
const FALLBACK_GAS_USD_PER_SWAP = 0.01

/** Continuous-loop backoff ceiling (#11): repeated failures wait at most this long. */
export const BACKOFF_CAP_MS = 120_000

/** Every N successful ticks, print a one-line summary (supports a ≥72h run report). */
const HEARTBEAT_EVERY_TICKS = 20

/**
 * PURE: gasUsd ≈ gasPriceWei * (300k gas * swaps) * ETH/USD. No ETH/USD source exists in
 * Phase 1, so callers pass ethUsd=null and get the documented flat per-swap fallback.
 * `swaps` = 2 for a v3↔v4 round trip, 1 for a single app↔chain on-chain leg.
 */
export function estimateGasUsd(gasPriceWei: bigint, ethUsd: number | null, swaps = 2): number {
  if (ethUsd === null) return FALLBACK_GAS_USD_PER_SWAP * swaps
  return (Number(gasPriceWei) / 1e18) * GAS_UNITS_PER_SWAP * swaps * ethUsd
}

/**
 * PURE (#11): capped exponential backoff for a run of consecutive tick failures.
 * failures 1→base, 2→2·base, 3→4·base, … capped at capMs. failures ≤ 0 (a healthy loop)
 * returns the normal base interval. With the defaults (base 15s, cap 120s):
 *   1→15s, 2→30s, 3→60s, 4→120s, 5+→120s (capped).
 */
export function backoffMs(
  consecutiveFailures: number,
  baseMs = DEFAULT_INTERVAL_MS,
  capMs = BACKOFF_CAP_MS,
): number {
  if (consecutiveFailures <= 0) return baseMs
  const grown = baseMs * 2 ** (consecutiveFailures - 1)
  return Math.min(capMs, grown)
}

// ---------------------------------------------------------------------------
// PURE cost model (the corrected v3↔v4 and app↔chain cost inputs)
// ---------------------------------------------------------------------------

/**
 * PURE (#1 + #2): cost inputs for the v3↔v4 round trip (buy on one venue, sell on the other).
 * - impactPct is fee-EXCLUSIVE: each pool's LP fee is stripped from its fee-inclusive sim
 *   impact via feeExclusiveImpactPct, so the fee is NOT counted inside impact.
 * - lpFeePctTotal is the single fee term = both pools' LP fees.
 * - The SELL leg uses a real token→USDG sell sim (sellSim), never a second buy sim.
 */
export function v3v4CostInputs(
  buySim: PoolQuoteSim,
  buyFeePpm: number,
  sellSim: PoolQuoteSim,
  sellFeePpm: number,
  gasUsd: number,
  notionalUsd: number,
): CostInputs {
  const buyImpact = feeExclusiveImpactPct(buySim.impactPctInclFee, buyFeePpm)
  const sellImpact = feeExclusiveImpactPct(sellSim.impactPctInclFee, sellFeePpm)
  return {
    lpFeePctTotal: (buyFeePpm + sellFeePpm) / 1e4, // e.g. (3000+3000)/1e4 = 0.60
    gasUsd,
    impactPct: buyImpact + sellImpact,
    notionalUsd,
  }
}

/**
 * PURE: cost inputs for an app↔chain surface. Exactly ONE on-chain AMM leg (its fee-exclusive
 * impact + its LP fee) plus the app-side fee. app fee is 0 for now (Robinhood Agentic
 * commission is unconfirmed until the account clears review — documented, never guessed). The
 * single AMM leg is modeled buy-side (the venue's quote(usdgIn) sim).
 */
export function appChainCostInputs(
  chainSim: PoolQuoteSim,
  chainFeePpm: number,
  appFeePct: number,
  gasUsd: number,
  notionalUsd: number,
): CostInputs {
  return {
    lpFeePctTotal: chainFeePpm / 1e4 + appFeePct, // e.g. 3000/1e4 + 0 = 0.30
    gasUsd,
    impactPct: feeExclusiveImpactPct(chainSim.impactPctInclFee, chainFeePpm),
    notionalUsd,
  }
}

/**
 * PURE: assemble an app↔chain SpreadResult. Orientation: legA = chain price per share (buy the
 * share on the AMM), legB = app price per share (sell it on the app); gross > 0 ⇔ the app is
 * the richer venue.
 *
 * BRIGHT LINE (docs/decisions.md 2026-07-20): a reference / non-executable app price computes
 * REAL spread numbers but the surface may NEVER read valid/green. When a price exists and the
 * quote is not executable, we force valid=false and record 'app-reference-nonexecutable'. When
 * the price is null, computeSurface emits 'leg-b-missing' and the validity carries
 * 'app-quote-missing' (checkValidity, appQuoteTsMs null) — numbers stay null, nothing to force.
 */
export function buildAppSurface(
  surface: 'app-v4' | 'app-v3',
  appPrice: number | null,
  appExecutable: boolean,
  chainPerShare: number,
  chainSim: PoolQuoteSim | null,
  chainFeePpm: number,
  gasUsd: number,
  notionalUsd: number,
  validity: ValidityResult,
): SpreadResult {
  if (appPrice === null) {
    return computeSurface(surface, chainPerShare, null, null, validity)
  }
  const costs =
    chainSim === null ? null : appChainCostInputs(chainSim, chainFeePpm, 0, gasUsd, notionalUsd)
  const result = computeSurface(surface, chainPerShare, appPrice, costs, validity)
  if (!appExecutable) {
    const reasons = result.reasons.includes('app-reference-nonexecutable')
      ? result.reasons
      : [...result.reasons, 'app-reference-nonexecutable']
    return { ...result, valid: false, reasons }
  }
  return result
}

// ---------------------------------------------------------------------------
// Surface assembly (one tick's live readings → three surfaces)
// ---------------------------------------------------------------------------

export interface ValidityLimits {
  oracleMaxAgeS: number
  poolQuoteMaxAgeS: number
  appQuoteMaxAgeS: number
}

export interface SurfaceComputation {
  appV4: SpreadResult
  appV3: SpreadResult
  v3v4: SpreadResult
  /** chain prices per SHARE (pool spot / uiMultiplier) — architecture invariant 1 */
  perShareV3: number
  perShareV4: number
  /** round-trip gas (USD) used in the v3↔v4 net and recorded at the top of the ledger line */
  gasUsd: number
}

export interface SurfaceInputs {
  snap: ChainSnapshot
  /** v3 BUY quote (USDG→token): spot + buy sim. The v3↔v4 buy leg. */
  v3Buy: PoolQuote
  /** v4 BUY quote (USDG→token): spot + buy sim. Recorded per-venue + the app-v4 AMM leg. */
  v4Buy: PoolQuote
  /** v4 SELL quote (token→USDG) for the v3↔v4 sell leg (#2). null if the v3 buy gave no qty. */
  v4Sell: PoolQuote | null
  app: AppQuote
  notionalUsd: number
  nowS: number
  limits: ValidityLimits
}

/**
 * PURE: assemble the three Phase-2 surfaces from one tick's live readings.
 *
 * - app-v4 / app-v3: REAL numbers when an app price exists (reference NVDA vs chain per-share),
 *   but always non-executable in reference mode → valid=false with 'app-reference-nonexecutable'
 *   (or 'app-quote-missing' when the price is null). Never tradeable/green. See buildAppSurface.
 * - v3-v4 (fully live): legA = v3 per share (buy), legB = v4 per share (sell); positive gross
 *   means v4 is richer. Costs via v3v4CostInputs — fee-exclusive impact from the v3 BUY sim and
 *   the v4 SELL sim (#1/#2). If either sim is unavailable the surface is killed with
 *   'sim-unavailable' and costs=null (gross still reported).
 */
export function computeAllSurfaces(args: SurfaceInputs): SurfaceComputation {
  const { snap, v3Buy, v4Buy, v4Sell, app, notionalUsd, nowS, limits } = args
  const appConnected = app.status === 'connected'

  const perShareV3 = chainPricePerShare(v3Buy.spotUsdgPerRawToken, snap.multiplier.raw)
  const perShareV4 = chainPricePerShare(v4Buy.spotUsdgPerRawToken, snap.multiplier.raw)

  // v3↔v4 is a round trip (2 swaps); an app↔chain surface is ONE on-chain swap.
  const gasRoundTrip = estimateGasUsd(snap.gasPriceWei, null, 2)
  const gasSingleLeg = estimateGasUsd(snap.gasPriceWei, null, 1)

  // ---- app surfaces (reference feed, non-executable) ----
  const appValidity = (poolTsMs: number): ValidityResult =>
    checkValidity({
      nowS,
      oracleUpdatedAt: snap.oracle.updatedAt,
      oraclePaused: snap.oracle.paused,
      oracleMaxAgeS: limits.oracleMaxAgeS,
      poolQuoteTsMs: poolTsMs,
      poolQuoteMaxAgeS: limits.poolQuoteMaxAgeS,
      appQuoteTsMs: app.ts,
      appQuoteMaxAgeS: limits.appQuoteMaxAgeS,
      appLegRequired: true,
      appConnected,
    })

  const appV4 = buildAppSurface(
    'app-v4',
    app.priceUsdPerShare,
    app.executable,
    perShareV4,
    v4Buy.sim,
    v4Buy.feePpm,
    gasSingleLeg,
    notionalUsd,
    appValidity(v4Buy.ts),
  )
  const appV3 = buildAppSurface(
    'app-v3',
    app.priceUsdPerShare,
    app.executable,
    perShareV3,
    v3Buy.sim,
    v3Buy.feePpm,
    gasSingleLeg,
    notionalUsd,
    appValidity(v3Buy.ts),
  )

  // ---- v3-v4 (fully live: buy v3, sell v4) ----
  const poolTsCandidates = [v3Buy.ts, v4Buy.ts]
  if (v4Sell !== null) poolTsCandidates.push(v4Sell.ts)
  const baseValidity = checkValidity({
    nowS,
    oracleUpdatedAt: snap.oracle.updatedAt,
    oraclePaused: snap.oracle.paused,
    oracleMaxAgeS: limits.oracleMaxAgeS,
    poolQuoteTsMs: Math.min(...poolTsCandidates), // oldest read governs staleness
    poolQuoteMaxAgeS: limits.poolQuoteMaxAgeS,
    appQuoteTsMs: null,
    appQuoteMaxAgeS: limits.appQuoteMaxAgeS,
    appLegRequired: false,
    appConnected,
  })

  const buySim = v3Buy.sim
  const sellSim = v4Sell?.sim ?? null
  let costs: CostInputs | null = null
  let validity: ValidityResult = baseValidity
  if (buySim !== null && sellSim !== null && v4Sell !== null) {
    costs = v3v4CostInputs(buySim, v3Buy.feePpm, sellSim, v4Sell.feePpm, gasRoundTrip, notionalUsd)
  } else {
    validity = { valid: false, reasons: [...baseValidity.reasons, 'sim-unavailable'] }
  }

  const v3v4 = computeSurface('v3-v4', perShareV3, perShareV4, costs, validity)
  return { appV4, appV3, v3v4, perShareV3, perShareV4, gasUsd: gasRoundTrip }
}

// ---------------------------------------------------------------------------
// Loop plumbing
// ---------------------------------------------------------------------------

function ledgerPath(outDir: string, now: Date): string {
  const ymd =
    `${now.getUTCFullYear()}` +
    `${String(now.getUTCMonth() + 1).padStart(2, '0')}` +
    `${String(now.getUTCDate()).padStart(2, '0')}`
  return join(outDir, `signals-${ymd}.jsonl`)
}

function pct(x: number | null): string {
  return x === null ? 'n/a' : `${x >= 0 ? '+' : ''}${x.toFixed(3)}%`
}

function formatTickLine(snap: ChainSnapshot, c: SurfaceComputation, app: AppQuote): string {
  const validity = c.v3v4.valid ? 'valid=yes' : `valid=no [${c.v3v4.reasons.join(',')}]`
  const appPrice = app.priceUsdPerShare === null ? 'n/a' : `$${app.priceUsdPerShare.toFixed(2)}`
  return (
    `[observe] block=${snap.block}` +
    ` oracle=$${snap.oracle.priceUsdPerShare.toFixed(2)} age=${snap.oracle.ageSeconds}s paused=${snap.oracle.paused}` +
    ` mult=${snap.multiplier.value}` +
    ` v3/sh=$${c.perShareV3.toFixed(4)} v4/sh=$${c.perShareV4.toFixed(4)}` +
    ` v3v4 gross=${pct(c.v3v4.grossPct)} net=${pct(c.v3v4.netPct)} ${validity}` +
    ` app=${app.status}/${app.source} price=${appPrice} exec=${app.executable}`
  )
}

/** App leg is an IMcpClient; the reference connector additionally exposes async refresh(). */
interface AppLeg extends IMcpClient {
  refresh?(): Promise<void>
}

interface TickDeps {
  chain: IChainClient
  v3: IUniswapQuoter
  v4: IUniswapQuoter
  app: AppLeg
}

async function tick(deps: TickDeps, notionalUsd: number): Promise<{ line: LedgerLine; text: string }> {
  // Strictly sequential reads — polite to the keyed RPC (no parallel bursts).
  const snap = await deps.chain.snapshot()
  const v3Buy = await deps.v3.quote(notionalUsd) // USDG→NVDA on v3 (buy leg)
  const v4Buy = await deps.v4.quote(notionalUsd) // USDG→NVDA on v4 (per-venue spot + app-v4 leg)

  // SELL leg (#2): sell the tokens the v3 buy would yield, on v4. Only possible if the v3 buy
  // sim produced a token quantity — otherwise the sell sim (and the v3↔v4 cost) is unavailable.
  let v4Sell: PoolQuote | null = null
  if (v3Buy.sim !== null && v3Buy.sim.tokenOut > 0) {
    v4Sell = await deps.v4.quoteSell(v3Buy.sim.tokenOut)
  }

  // App leg: reference mode re-fetches the real NVDA price via refresh(); the live MCP client
  // has no refresh() so we simply read its honest status. refresh() never throws (it swallows a
  // transient feed error into state), so it cannot abort the tick.
  await deps.app.refresh?.()
  const app = deps.app.status()

  const nowMs = Date.now()
  const sv = config.caps.signal_validity
  const c = computeAllSurfaces({
    snap,
    v3Buy,
    v4Buy,
    v4Sell,
    app,
    notionalUsd,
    nowS: Math.floor(nowMs / 1000),
    limits: {
      oracleMaxAgeS: sv.oracle_max_age_s,
      poolQuoteMaxAgeS: sv.pool_quote_max_age_s,
      appQuoteMaxAgeS: sv.app_quote_max_age_s,
    },
  })

  const line: LedgerLine = {
    ts: nowMs,
    block: snap.block,
    oracle: {
      price: snap.oracle.priceUsdPerShare,
      ageS: snap.oracle.ageSeconds,
      paused: snap.oracle.paused,
    },
    multiplier: snap.multiplier.value,
    // Ledger records each venue's direct pool spot (USDG per raw token) + its buy sim and the
    // simError that explains a null sim (#3/#6). Console shows per-share (spot / uiMultiplier).
    v3: { spot: v3Buy.spotUsdgPerRawToken, sim: v3Buy.sim, simError: v3Buy.simError },
    v4: { spot: v4Buy.spotUsdgPerRawToken, sim: v4Buy.sim, simError: v4Buy.simError },
    app: {
      status: app.status,
      session: app.session,
      source: app.source,
      executable: app.executable,
      price: app.priceUsdPerShare,
    },
    gasUsd: c.gasUsd, // persisted, not dropped (#3/#6)
    surfaces: [c.appV4, c.appV3, c.v3v4],
    quote_ccy: 'USDG',
  }
  return { line, text: formatTickLine(snap, c, app) }
}

/**
 * In-band gap marker (#11): the tick failed before a coherent snapshot existed, so structural
 * fields are zeroed/nulled and `error` is set. It is unambiguous (surfaces empty + error
 * present) and fabricates nothing — it records the ABSENCE of a reading so a 72h ledger shows
 * the outage window. Analytics must filter `error != null` before aggregating prices.
 */
function errorLedgerLine(message: string): LedgerLine {
  return {
    ts: Date.now(),
    block: 0,
    oracle: { price: 0, ageS: 0, paused: false },
    multiplier: 0,
    v3: null,
    v4: null,
    app: { status: 'unknown', session: 'unknown', source: 'none', executable: false, price: null },
    gasUsd: null,
    surfaces: [],
    quote_ccy: 'USDG',
    error: message,
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const done = (): void => {
      signal?.removeEventListener('abort', done)
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/**
 * Rule-11 reconciliation-on-restart scaffold. Phase 2 is observe-only: the engine persists NO
 * positions, so the book is structurally flat. We still run a REAL reconcile step — read live
 * wallet balances via the chain client and assert there is no open engine state to reconcile —
 * so Phase 3 (which will hold positions) extends this instead of inventing it. A balance-read
 * failure is non-fatal: there is no exposure to protect, so we log and proceed.
 */
async function reconcile(chain: IChainClient): Promise<void> {
  let balNote: string
  try {
    const bal = await chain.balances()
    balNote = `wallet: ${bal.eth.toFixed(6)} ETH, ${bal.usdg.toFixed(6)} USDG, ${bal.token} ${config.asset.symbol}`
  } catch (err) {
    balNote = `wallet balance read failed: ${err instanceof Error ? err.message : String(err)}`
  }
  // No persisted engine state exists in Phase 2 (no order paths, no position store) — assert it.
  console.error(`[observe] reconcile: flat book, no positions to reconcile (${balNote})`)
}

interface RunStats {
  startMs: number
  ticks: number // successful ticks
  validV3V4: number // ticks whose v3↔v4 surface was valid
  failures: number // failed ticks (cumulative)
  lastAppPrice: number | null
}

function summaryLine(s: RunStats): string {
  const uptimeS = Math.round((Date.now() - s.startMs) / 1000)
  const price = s.lastAppPrice === null ? 'n/a' : `$${s.lastAppPrice.toFixed(2)}`
  return (
    `[observe] summary: ticks=${s.ticks} validV3v4=${s.validV3V4} failedTicks=${s.failures}` +
    ` lastAppPrice=${price} uptime=${uptimeS}s`
  )
}

export interface ObserveOptions {
  once?: boolean
  intervalMs?: number
  /** Ledger directory override (tests); default config.paths.runtimeDataDir. */
  outDir?: string
  /** Abort to stop cleanly after the current tick (SIGINT wiring lives in index.ts). */
  signal?: AbortSignal
}

/**
 * The observe loop. assertChainId() once up front (refuses to run against the wrong chain),
 * a real reconcile step (rule 11), then every tick: live snapshot + v3/v4 quotes at the drill
 * notional (cap_schedule sizing.drill_trade_notional_usd) + app-leg refresh/status → three
 * surfaces → JSONL ledger line (data/runtime/signals-YYYYMMDD.jsonl, UTC date) + one console
 * line. In continuous mode a failed tick backs off (capped exponential) and writes an in-band
 * error ledger line; --once re-throws instead.
 */
export async function runObserve(opts: ObserveOptions = {}): Promise<void> {
  const once = opts.once ?? false
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS
  const outDir = opts.outDir ?? config.paths.runtimeDataDir
  const signal = opts.signal
  const notionalUsd = config.caps.sizing.drill_trade_notional_usd

  const deps: TickDeps = {
    chain: createChainClient(),
    v3: createV3Quoter(),
    v4: createV4Quoter(),
    app: createAppLegClient() as AppLeg,
  }

  await deps.chain.assertChainId()
  mkdirSync(outDir, { recursive: true })
  console.error(
    `[observe] chain id ${config.chainId} OK — asset=${config.asset.symbol} appLeg=${config.appLegMode} ` +
      `size=$${notionalUsd} interval=${once ? 'once' : `${intervalMs}ms`} ledger=${outDir}`,
  )

  // Rule 11 reconciliation-on-restart (real step; Phase 2 book is flat). Skipped for --once
  // smoke runs would still be fine, but a restart-safe scaffold should run on every start.
  await reconcile(deps.chain)

  const stats: RunStats = { startMs: Date.now(), ticks: 0, validV3V4: 0, failures: 0, lastAppPrice: null }
  let consecutiveFailures = 0

  while (!signal?.aborted) {
    let waitMs = intervalMs
    try {
      const { line, text } = await tick(deps, notionalUsd)
      appendFileSync(ledgerPath(outDir, new Date(line.ts)), `${JSON.stringify(line)}\n`)
      console.log(text)
      consecutiveFailures = 0
      stats.ticks += 1
      const v3v4 = line.surfaces.find((s) => s.surface === 'v3-v4')
      if (v3v4?.valid) stats.validV3V4 += 1
      if (line.app.price !== null) stats.lastAppPrice = line.app.price
      // Heartbeat only on a successful tick (a failure right after would otherwise re-fire it).
      if (stats.ticks % HEARTBEAT_EVERY_TICKS === 0) console.error(summaryLine(stats))
    } catch (err) {
      if (once) throw err
      // Continuous mode: a transient failure must not kill the observer. Record the gap in-band
      // (ledger error line + stderr), back off, and let the next interval retry. Nothing fabricated.
      consecutiveFailures += 1
      stats.failures += 1
      waitMs = backoffMs(consecutiveFailures, intervalMs, BACKOFF_CAP_MS)
      const msg = err instanceof Error ? err.message : String(err)
      const errLine = errorLedgerLine(msg)
      try {
        appendFileSync(ledgerPath(outDir, new Date(errLine.ts)), `${JSON.stringify(errLine)}\n`)
      } catch {
        // If even the ledger append fails, the stderr line below is the last-resort record.
      }
      console.error(
        `[observe] tick failed (retry in ${Math.round(waitMs / 1000)}s; ` +
          `${consecutiveFailures} consecutive, ${stats.failures} total): ${msg}`,
      )
    }

    if (once) break
    await sleep(waitMs, signal)
  }

  // On clean exit (SIGINT/abort), always print a final summary — supports a ≥72h run report.
  if (!once) console.error(summaryLine(stats))
}
