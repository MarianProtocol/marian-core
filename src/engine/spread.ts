// PURE spread math — no I/O, no chain access, no imports beyond the frozen types.
// Contract: docs/architecture.md invariants 1–4. Verified against the live-measured
// v3 NVDA/USDG pool state in docs/evidence/2026-07-15/uni-liq/result.json.
import type { CostInputs, SpreadResult, Surface, ValidityResult } from '../types.js'

/** 2^96 as a double — exact (a power of two is exactly representable). */
const Q96 = 2 ** 96

/** Robinhood Chain quote asset (USDG) has 6 decimals — VERIFIED LIVE (config/assets.yaml). */
const USDG_DECIMALS = 6
/** Robinhood Chain stock tokens have 18 decimals — VERIFIED LIVE (docs/evidence/2026-07-15/uni-liq/result.json). */
const TOKEN_DECIMALS = 18

/**
 * Convert a Uniswap sqrtPriceX96 to the price of ONE token1, denominated in token0,
 * normalized for both tokens' decimals (human units).
 *
 * Uniswap convention: sqrtPriceX96 = sqrt(rawToken1PerRawToken0) * 2^96. So
 *   rawToken1PerRawToken0 = (sqrtPriceX96 / 2^96)^2
 *   humanToken0PerToken1  = (1 / rawToken1PerRawToken0) * 10^(decimals1 - decimals0)
 *
 * Example (live v3 NVDA pool, token0 = USDG/6dec, token1 = NVDA/18dec):
 * sqrtPriceX96 = 5441084307826889558363802005118008 → ~212.0255786 USDG per NVDA token.
 *
 * Double precision: Number(bigint) and the squaring cost ≲ 1e-15 relative error —
 * far inside the 1e-6 tolerances used against live measurements.
 *
 * @throws if sqrtPriceX96 <= 0 (uninitialized pool).
 */
export function sqrtPriceX96ToPrice(sqrtPriceX96: bigint, decimals0: number, decimals1: number): number {
  if (sqrtPriceX96 <= 0n) {
    throw new Error(`sqrtPriceX96 must be positive (uninitialized pool?), got ${sqrtPriceX96}`)
  }
  const sqrtP = Number(sqrtPriceX96) / Q96
  const rawToken1PerRawToken0 = sqrtP * sqrtP
  return (1 / rawToken1PerRawToken0) * 10 ** (decimals1 - decimals0)
}

/**
 * Orientation helper for our USDG(6)/stock-token(18) pools: returns the pool spot as
 * USDG per 1 raw stock token (human units), regardless of token ordering.
 *
 * - USDG = token0 (v3 NVDA pool; v4 pools, since 0x5fc5… < 0xd060…):
 *   sqrtPriceX96ToPrice(sqrtP, 6, 18) is already USDG-per-token.
 * - USDG = token1 (stock address sorts below USDG, e.g. TSLA 0x322F…):
 *   sqrtPriceX96ToPrice(sqrtP, 18, 6) is token-per-USDG — invert it.
 */
export function poolSpotUsdgPerToken(sqrtPriceX96: bigint, usdgIsToken0: boolean): number {
  if (usdgIsToken0) {
    return sqrtPriceX96ToPrice(sqrtPriceX96, USDG_DECIMALS, TOKEN_DECIMALS)
  }
  return 1 / sqrtPriceX96ToPrice(sqrtPriceX96, TOKEN_DECIMALS, USDG_DECIMALS)
}

/**
 * BUY-leg price impact (USDG -> token), fee-INCLUSIVE, in percent.
 * The effective price paid per token is above spot, so a positive result is a cost.
 *   impact = (effPrice / spot - 1) * 100
 * This is the single tested definition the v3/v4 quoters use to fill PoolQuoteSim.impactPctInclFee.
 *
 * @throws if spot is not a positive finite number (a non-price cannot anchor an impact).
 */
export function buyImpactPctInclFee(effPriceUsdgPerToken: number, spot: number): number {
  if (!Number.isFinite(spot) || spot <= 0) {
    throw new Error(`buyImpactPctInclFee: spot must be positive and finite, got ${spot}`)
  }
  return (effPriceUsdgPerToken / spot - 1) * 100
}

/**
 * SELL-leg price impact (token -> USDG), fee-INCLUSIVE, in percent.
 * The effective price received per token is below spot, so a positive result is a cost —
 * the SAME sign convention as the buy leg, so the two legs' impacts simply add for a round trip.
 *   impact = (1 - effPrice / spot) * 100
 *
 * @throws if spot is not a positive finite number.
 */
export function sellImpactPctInclFee(effPriceUsdgPerToken: number, spot: number): number {
  if (!Number.isFinite(spot) || spot <= 0) {
    throw new Error(`sellImpactPctInclFee: spot must be positive and finite, got ${spot}`)
  }
  return (1 - effPriceUsdgPerToken / spot) * 100
}

/**
 * Strip the LP fee out of a fee-INCLUSIVE quoter impact, leaving pure price impact (slippage).
 * Review finding #1: the v3<->v4 net double-counted the LP fee — it appeared BOTH in
 * `lpFeePctTotal` AND inside each sim's `impactPctInclFee`. Keep `lpFeePctTotal` as the single
 * fee term and feed the engine a fee-EXCLUSIVE impact per leg via this helper. feePpm is the
 * pool's fee in parts-per-million (3000 = 0.30%), so the fee in percent is feePpm / 1e4.
 *
 * @param impactPctInclFee a PoolQuoteSim.impactPctInclFee (buy or sell — both are fee-inclusive)
 * @param feePpm the pool's PoolQuote.feePpm (3000 = 0.30%)
 * @throws if feePpm is negative or non-finite.
 */
export function feeExclusiveImpactPct(impactPctInclFee: number, feePpm: number): number {
  if (!Number.isFinite(feePpm) || feePpm < 0) {
    throw new Error(`feeExclusiveImpactPct: feePpm must be non-negative and finite, got ${feePpm}`)
  }
  return impactPctInclFee - feePpm / 1e4
}

/**
 * Architecture invariant 1: chain_price_per_share = pool_price_usdg_per_raw_token / uiMultiplier.
 * The Chainlink oracle already incorporates the split multiplier; raw AMM prices do not.
 *
 * @param poolPriceUsdgPerRawToken pool spot in USDG per raw token (from poolSpotUsdgPerToken)
 * @param uiMultiplierRaw token.uiMultiplier(), 1e18-scaled (1e18 = 1.0)
 * @throws if uiMultiplierRaw <= 0 (a zero/negative multiplier is not a price, it is corrupt data)
 */
export function chainPricePerShare(poolPriceUsdgPerRawToken: number, uiMultiplierRaw: bigint): number {
  if (uiMultiplierRaw <= 0n) {
    throw new Error(`uiMultiplier must be positive, got ${uiMultiplierRaw}`)
  }
  return poolPriceUsdgPerRawToken / (Number(uiMultiplierRaw) / 1e18)
}

/**
 * Gross spread in percent: (b/a - 1) * 100.
 *
 * ORIENTATION: `a` is the price on the venue we would BUY on, `b` the price on the venue
 * we would SELL on ("sell b, buy a"). Positive when b > a — i.e. the sell venue is richer
 * than the buy venue and the round trip captures (b/a - 1)*100 percent before costs.
 * Negative means the orientation loses money before costs.
 *
 * @throws if `a` is not a positive finite number (prices must be > 0).
 */
export function grossSpreadPct(a: number, b: number): number {
  if (!Number.isFinite(a) || a <= 0) {
    throw new Error(`grossSpreadPct: buy-leg price 'a' must be positive and finite, got ${a}`)
  }
  return (b / a - 1) * 100
}

/**
 * Net spread in percent: gross minus LP fees (both legs), measured quoter impact, and
 * gas expressed as a percentage of the trade notional (gasUsd / notionalUsd * 100).
 *
 * @throws if costs.notionalUsd <= 0 (gas cannot be expressed as a pct of nothing).
 */
export function netSpreadPct(grossPct: number, costs: CostInputs): number {
  if (!Number.isFinite(costs.notionalUsd) || costs.notionalUsd <= 0) {
    throw new Error(`netSpreadPct: notionalUsd must be positive, got ${costs.notionalUsd}`)
  }
  const gasPct = (costs.gasUsd / costs.notionalUsd) * 100
  return grossPct - costs.lpFeePctTotal - costs.impactPct - gasPct
}

/**
 * Assemble a SpreadResult for one surface.
 *
 * Leg orientation follows grossSpreadPct: legA = buy-leg price, legB = sell-leg price.
 *
 * - legA or legB null → grossPct AND netPct null, valid false, reason 'leg-a-missing'/'leg-b-missing'.
 * - legA or legB non-finite or ≤ 0 (a corrupt live read is not a price) → treated like a missing
 *   leg: grossPct AND netPct null, valid false, reason 'leg-a-invalid'/'leg-b-invalid'. A bad read
 *   must degrade to an invalid signal, never crash the observe loop or emit NaN into the ledger.
 * - costs null (legs present) → grossPct computed, netPct null, valid false, reason 'costs-missing'
 *   (SpreadResult contract: grossPct is null only when a LEG is missing/invalid).
 * - costs with non-finite fields → netPct null, valid false, reason 'costs-invalid'.
 * - validity reasons are always merged in (first), and any invalid validity kills the signal —
 *   it never adjusts the numbers (architecture invariant 5).
 */
export function computeSurface(
  surface: Surface,
  legA: number | null,
  legB: number | null,
  costs: CostInputs | null,
  validity: ValidityResult,
): SpreadResult {
  const reasons = [...validity.reasons]
  const legABad = legA !== null && (!Number.isFinite(legA) || legA <= 0)
  const legBBad = legB !== null && (!Number.isFinite(legB) || legB <= 0)
  const costsBad =
    costs !== null &&
    (!Number.isFinite(costs.lpFeePctTotal) || !Number.isFinite(costs.impactPct) || !Number.isFinite(costs.gasUsd))
  if (legA === null) reasons.push('leg-a-missing')
  if (legB === null) reasons.push('leg-b-missing')
  if (legABad) reasons.push('leg-a-invalid')
  if (legBBad) reasons.push('leg-b-invalid')
  if (costs === null) reasons.push('costs-missing')
  if (costsBad) reasons.push('costs-invalid')

  if (legA === null || legB === null || legABad || legBBad) {
    return { surface, grossPct: null, netPct: null, valid: false, reasons }
  }

  const grossPct = grossSpreadPct(legA, legB)
  if (costsBad) {
    return { surface, grossPct, netPct: null, valid: false, reasons }
  }
  if (costs === null) {
    return { surface, grossPct, netPct: null, valid: false, reasons }
  }

  const netPct = netSpreadPct(grossPct, costs)
  return { surface, grossPct, netPct, valid: validity.valid, reasons }
}
