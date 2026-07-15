// src/service/observe.ts — observe-only loop (docs/architecture.md module map).
// ZERO order paths, ZERO mocks: every tick reads the LIVE chain (snapshot + both venue
// quotes) plus the honest MCP status, computes all three surfaces via the pure engine,
// appends one LedgerLine to the JSONL ledger, and prints one console line.
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { config } from '../config.js'
import { createChainClient } from '../connectors/chain.js'
import { createMcpClient } from '../connectors/mcp.js'
import { createV3Quoter, createV4Quoter } from '../connectors/uniswap.js'
import { chainPricePerShare, computeSurface } from '../engine/spread.js'
import { checkValidity } from '../engine/validity.js'
import type {
  AppQuote,
  ChainSnapshot,
  CostInputs,
  IChainClient,
  IMcpClient,
  IVenueQuoter,
  LedgerLine,
  PoolQuote,
  SpreadResult,
  ValidityResult,
} from '../types.js'

export const DEFAULT_INTERVAL_MS = 15_000 // polite default against the keyed RPC

/** Two swaps (buy on one venue, sell on the other) at ~300k gas each. */
const GAS_UNITS_TWO_SWAPS = 600_000

/**
 * Flat gas fallback while this chain exposes no ETH/USD oracle we read (Phase 1: the only
 * configured Chainlink feed is the selected stock). Anchor: at the Arbitrum-Orbit floor
 * gas price (~0.01 gwei), 600k gas = 6e-6 ETH ≈ $0.02 at ETH ≈ $3.3k. At the elevated gas
 * price observed 2026-07-15 (~0.06 gwei) true cost is a few cents higher — on the $10
 * drill notional that is ≤ ~0.1pp of net, and Phase 1 signals are observe-only.
 */
const FALLBACK_GAS_USD = 0.02

/**
 * PURE: gasUsd ≈ gasPriceWei * 600k gas * ETH/USD. No ETH/USD source exists in Phase 1,
 * so callers pass ethUsd=null and get the documented flat fallback.
 */
export function estimateGasUsd(gasPriceWei: bigint, ethUsd: number | null): number {
  if (ethUsd === null) return FALLBACK_GAS_USD
  return (Number(gasPriceWei) / 1e18) * GAS_UNITS_TWO_SWAPS * ethUsd
}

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
  gasUsd: number
}

/**
 * PURE: assemble the three Phase-1 surfaces from one tick's live readings.
 *
 * - app-v4 / app-v3: appLegRequired=true. No app quote exists until MCP OAuth is
 *   provisioned, so both legs and costs are passed as null — the surfaces come out
 *   invalid (reasons from checkValidity: 'app-disconnected'/'app-quote-missing', plus
 *   'leg-*-missing'/'costs-missing') with null gross/net. Never fabricated.
 * - v3-v4: both legs are chain prices per share = chainPricePerShare(spot, multiplierRaw).
 *   Orientation: legA = v3 (buy), legB = v4 (sell) — positive gross means v4 is richer.
 *   Costs: lpFeePctTotal = both pools' LP fees (0.30% + 0.30% = 0.60%); impactPct = the
 *   sum of the two quoter sims' measured impactPctInclFee (task-specified; note the sims
 *   include the LP fee, so fees are counted in both terms — a deliberately conservative
 *   net for Phase 1 observe); gasUsd per estimateGasUsd. If either sim is unavailable the
 *   surface is killed with reason 'sim-unavailable' and costs=null (gross still reported).
 */
export function computeAllSurfaces(
  snap: ChainSnapshot,
  v3q: PoolQuote,
  v4q: PoolQuote,
  app: AppQuote,
  notionalUsd: number,
  nowS: number,
  limits: ValidityLimits,
): SurfaceComputation {
  const appConnected = app.status === 'connected'

  const appSurface = (surface: 'app-v4' | 'app-v3', poolTsMs: number): SpreadResult => {
    const validity = checkValidity({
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
    return computeSurface(surface, null, null, null, validity)
  }

  const appV4 = appSurface('app-v4', v4q.ts)
  const appV3 = appSurface('app-v3', v3q.ts)

  // ---- v3-v4 (fully live today) ----
  const perShareV3 = chainPricePerShare(v3q.spotUsdgPerRawToken, snap.multiplier.raw)
  const perShareV4 = chainPricePerShare(v4q.spotUsdgPerRawToken, snap.multiplier.raw)

  const baseValidity = checkValidity({
    nowS,
    oracleUpdatedAt: snap.oracle.updatedAt,
    oraclePaused: snap.oracle.paused,
    oracleMaxAgeS: limits.oracleMaxAgeS,
    poolQuoteTsMs: Math.min(v3q.ts, v4q.ts), // older read governs staleness
    poolQuoteMaxAgeS: limits.poolQuoteMaxAgeS,
    appQuoteTsMs: null,
    appQuoteMaxAgeS: limits.appQuoteMaxAgeS,
    appLegRequired: false,
    appConnected,
  })

  const gasUsd = estimateGasUsd(snap.gasPriceWei, null) // no ETH/USD oracle in Phase 1
  const v3sim = v3q.sim
  const v4sim = v4q.sim
  let costs: CostInputs | null = null
  let validity: ValidityResult = baseValidity
  if (v3sim !== null && v4sim !== null) {
    costs = {
      lpFeePctTotal: (v3q.feePpm + v4q.feePpm) / 10_000, // ppm -> pct: 3000 + 3000 -> 0.6
      gasUsd,
      impactPct: v3sim.impactPctInclFee + v4sim.impactPctInclFee,
      notionalUsd,
    }
  } else {
    validity = { valid: false, reasons: [...baseValidity.reasons, 'sim-unavailable'] }
  }

  const v3v4 = computeSurface('v3-v4', perShareV3, perShareV4, costs, validity)
  return { appV4, appV3, v3v4, perShareV3, perShareV4, gasUsd }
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
  return (
    `[observe] block=${snap.block}` +
    ` oracle=$${snap.oracle.priceUsdPerShare.toFixed(2)} age=${snap.oracle.ageSeconds}s paused=${snap.oracle.paused}` +
    ` mult=${snap.multiplier.value}` +
    ` v3/sh=$${c.perShareV3.toFixed(4)} v4/sh=$${c.perShareV4.toFixed(4)}` +
    ` v3v4 gross=${pct(c.v3v4.grossPct)} net=${pct(c.v3v4.netPct)} ${validity}` +
    ` app=${app.status}`
  )
}

interface TickDeps {
  chain: IChainClient
  v3: IVenueQuoter
  v4: IVenueQuoter
  mcp: IMcpClient
}

async function tick(deps: TickDeps, notionalUsd: number): Promise<{ line: LedgerLine; text: string }> {
  // Strictly sequential reads — polite to the keyed RPC (no parallel bursts).
  const snap = await deps.chain.snapshot()
  const v3q = await deps.v3.quote(notionalUsd)
  const v4q = await deps.v4.quote(notionalUsd)
  const app = deps.mcp.status()

  const nowMs = Date.now()
  const sv = config.caps.signal_validity
  const c = computeAllSurfaces(snap, v3q, v4q, app, notionalUsd, Math.floor(nowMs / 1000), {
    oracleMaxAgeS: sv.oracle_max_age_s,
    poolQuoteMaxAgeS: sv.pool_quote_max_age_s,
    appQuoteMaxAgeS: sv.app_quote_max_age_s,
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
    // Ledger records the venues' direct pool spots (USDG per raw token); the console line
    // shows per-share (spot / uiMultiplier). Identical while the multiplier is 1.0.
    v3: { spot: v3q.spotUsdgPerRawToken, sim: v3q.sim },
    v4: { spot: v4q.spotUsdgPerRawToken, sim: v4q.sim },
    app: { status: app.status, session: app.session },
    surfaces: [c.appV4, c.appV3, c.v3v4],
    quote_ccy: 'USDG',
  }
  return { line, text: formatTickLine(snap, c, app) }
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

export interface ObserveOptions {
  once?: boolean
  intervalMs?: number
  /** Ledger directory override (tests); default config.paths.runtimeDataDir. */
  outDir?: string
  /** Abort to stop cleanly after the current tick (SIGINT wiring lives in index.ts). */
  signal?: AbortSignal
}

/**
 * The observe loop. assertChainId() once up front (refuses to run against the wrong
 * chain), then every tick: live snapshot + v3/v4 quotes at the drill notional
 * (cap_schedule sizing.drill_trade_notional_usd) + MCP status -> three surfaces ->
 * JSONL ledger line (data/runtime/signals-YYYYMMDD.jsonl, UTC date) + one console line.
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
    mcp: createMcpClient(),
  }

  await deps.chain.assertChainId()
  mkdirSync(outDir, { recursive: true })
  console.error(
    `[observe] chain id ${config.chainId} OK — asset=${config.asset.symbol} size=$${notionalUsd} ` +
      `interval=${once ? 'once' : `${intervalMs}ms`} ledger=${outDir}`,
  )

  while (!signal?.aborted) {
    try {
      const { line, text } = await tick(deps, notionalUsd)
      appendFileSync(ledgerPath(outDir, new Date(line.ts)), `${JSON.stringify(line)}\n`)
      console.log(text)
    } catch (err) {
      if (once) throw err
      // Continuous mode: a transient RPC failure must not kill the observer; the miss is
      // logged honestly and the next interval retries. Nothing is fabricated for the gap.
      console.error(
        `[observe] tick failed (will retry next interval): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (once) break
    await sleep(intervalMs, signal)
  }
}
