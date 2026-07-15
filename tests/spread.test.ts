// Pure-math tests — explicit parameter values only, ZERO mocks.
// Live-measured anchors come from docs/evidence/2026-07-15/uni-liq/result.json
// (real on-chain slot0 reads, Robinhood Chain id 4663, captured 2026-07-15).
import { describe, expect, it } from 'vitest'
import {
  chainPricePerShare,
  computeSurface,
  grossSpreadPct,
  netSpreadPct,
  poolSpotUsdgPerToken,
  sqrtPriceX96ToPrice,
} from '../src/engine/spread.js'
import type { CostInputs, ValidityResult } from '../src/types.js'

const relErr = (actual: number, expected: number) => Math.abs(actual - expected) / Math.abs(expected)

/**
 * Hand-construct a sqrtPriceX96 for a known human price (USDG per stock token) in a
 * USDG(6)/token(18) pool: sqrtPriceX96 = sqrt(rawToken1PerRawToken0) * 2^96.
 * - USDG = token0: raw price = raw token per raw USDG = 10^(18-6) / P
 * - USDG = token1: raw price = raw USDG per raw token = P * 10^(6-18)
 */
function sqrtX96FromUsdgPerToken(usdgPerToken: number, usdgIsToken0: boolean): bigint {
  const raw = usdgIsToken0 ? 10 ** (18 - 6) / usdgPerToken : usdgPerToken * 10 ** (6 - 18)
  return BigInt(Math.round(Math.sqrt(raw) * 2 ** 96))
}

// ---- live-measured anchors (docs/evidence/2026-07-15/uni-liq/result.json) ----
// v3 NVDA/USDG fee-3000 pool 0xB944…7E2B — token0 = USDG (stock_is_token0: false)
const NVDA_V3_SQRT = 5441084307826889558363802005118008n
const NVDA_V3_PRICE = 212.0255786144384
// v3 QQQ/USDG fee-3000 pool — token0 = USDG
const QQQ_V3_SQRT = 2956385578314760798955233210722559n
const QQQ_V3_PRICE = 718.1861363265564
// v3 TSLA/USDG fee-3000 pool — token0 = TSLA (stock_is_token0: true → USDG is token1)
const TSLA_V3_SQRT = 1574004040266835820723800n
const TSLA_V3_PRICE = 394.6867237804462

describe('sqrtPriceX96ToPrice', () => {
  it('reproduces the REAL measured v3 NVDA value: USDG=token0 → ~212.0255786 USDG/NVDA', () => {
    const price = sqrtPriceX96ToPrice(NVDA_V3_SQRT, 6, 18)
    expect(relErr(price, NVDA_V3_PRICE)).toBeLessThan(1e-6)
  })

  it('round-trips a hand-computed sqrtPriceX96, USDG as token0 (6/18), within 1e-9 relative', () => {
    // price 212 USDG/token, USDG=token0: raw token1-per-token0 = 1e12 / 212
    const sqrt = sqrtX96FromUsdgPerToken(212, true)
    expect(relErr(sqrtPriceX96ToPrice(sqrt, 6, 18), 212)).toBeLessThan(1e-9)
  })

  it('round-trips with USDG as token1 (18/6): returns token-per-USDG, within 1e-9 relative', () => {
    // price 394.6867 USDG/token, USDG=token1: sqrtPriceX96ToPrice(sqrt, 18, 6) = token per USDG
    const sqrt = sqrtX96FromUsdgPerToken(394.6867, false)
    expect(relErr(sqrtPriceX96ToPrice(sqrt, 18, 6), 1 / 394.6867)).toBeLessThan(1e-9)
  })

  it('handles equal decimals (pure ratio) exactly: price 4 → 0.25 token0 per token1', () => {
    // raw token1-per-token0 = 4 → sqrt = 2 → sqrtPriceX96 = 2 * 2^96 (exact bigint)
    const sqrt = 2n * 2n ** 96n
    expect(sqrtPriceX96ToPrice(sqrt, 18, 18)).toBeCloseTo(0.25, 12)
  })

  it('throws on zero / negative sqrtPriceX96 (uninitialized pool)', () => {
    expect(() => sqrtPriceX96ToPrice(0n, 6, 18)).toThrow(/positive/)
    expect(() => sqrtPriceX96ToPrice(-1n, 6, 18)).toThrow(/positive/)
  })
})

describe('poolSpotUsdgPerToken (orientation helper, 6/18 pools)', () => {
  it('USDG=token0: reproduces live NVDA v3 spot ~212.0255786 (1e-6 relative)', () => {
    expect(relErr(poolSpotUsdgPerToken(NVDA_V3_SQRT, true), NVDA_V3_PRICE)).toBeLessThan(1e-6)
  })

  it('USDG=token0: reproduces live QQQ v3 spot ~718.1861 (1e-6 relative)', () => {
    expect(relErr(poolSpotUsdgPerToken(QQQ_V3_SQRT, true), QQQ_V3_PRICE)).toBeLessThan(1e-6)
  })

  it('USDG=token1 (inverted orientation): reproduces live TSLA v3 spot ~394.6867 (1e-6 relative)', () => {
    expect(relErr(poolSpotUsdgPerToken(TSLA_V3_SQRT, false), TSLA_V3_PRICE)).toBeLessThan(1e-6)
  })

  it('both orientations of the SAME human price agree within 1e-9 relative', () => {
    const p0 = poolSpotUsdgPerToken(sqrtX96FromUsdgPerToken(212, true), true)
    const p1 = poolSpotUsdgPerToken(sqrtX96FromUsdgPerToken(212, false), false)
    expect(relErr(p0, 212)).toBeLessThan(1e-9)
    expect(relErr(p1, 212)).toBeLessThan(1e-9)
    expect(relErr(p0, p1)).toBeLessThan(1e-9)
  })
})

describe('chainPricePerShare (invariant 1: pool price / uiMultiplier)', () => {
  it('multiplier 1.0 (1e18 raw) is identity', () => {
    expect(chainPricePerShare(NVDA_V3_PRICE, 10n ** 18n)).toBe(NVDA_V3_PRICE)
  })

  it('multiplier 2.0 (post 2:1 split state) halves the per-share price', () => {
    expect(chainPricePerShare(212, 2n * 10n ** 18n)).toBe(106)
  })

  it('multiplier 0.5 (5e17 raw) doubles the per-share price', () => {
    expect(chainPricePerShare(212, 5n * 10n ** 17n)).toBe(424)
  })

  it('throws on zero and negative multiplier', () => {
    expect(() => chainPricePerShare(212, 0n)).toThrow(/positive/)
    expect(() => chainPricePerShare(212, -(10n ** 18n))).toThrow(/positive/)
  })
})

describe('grossSpreadPct (orientation: sell b, buy a)', () => {
  it('positive when b > a: buy at 100, sell at 101 → +1%', () => {
    expect(grossSpreadPct(100, 101)).toBeCloseTo(1, 9)
  })

  it('negative when b < a: buy at 101, sell at 100 → ~-0.9901%', () => {
    expect(grossSpreadPct(101, 100)).toBeCloseTo(-100 / 101, 9)
    expect(grossSpreadPct(101, 100)).toBeLessThan(0)
  })

  it('zero when legs are equal', () => {
    expect(grossSpreadPct(212.02, 212.02)).toBe(0)
  })

  it('is NOT symmetric — orientation matters', () => {
    expect(grossSpreadPct(100, 102)).not.toBeCloseTo(-grossSpreadPct(102, 100), 12)
  })

  it('throws when the buy-leg price a is zero or negative', () => {
    expect(() => grossSpreadPct(0, 100)).toThrow(/positive/)
    expect(() => grossSpreadPct(-5, 100)).toThrow(/positive/)
  })
})

describe('netSpreadPct (gross − LP fees − impact − gas%)', () => {
  it('subtracts fees, impact, and gas-as-pct-of-notional: 1.0 − 0.6 − 0.2 − (0.05/25*100) = 0', () => {
    const costs: CostInputs = { lpFeePctTotal: 0.6, gasUsd: 0.05, impactPct: 0.2, notionalUsd: 25 }
    expect(netSpreadPct(1.0, costs)).toBeCloseTo(0, 12)
  })

  it('gas pct math: $1 gas on $1000 notional costs exactly 0.1%', () => {
    const costs: CostInputs = { lpFeePctTotal: 0, gasUsd: 1, impactPct: 0, notionalUsd: 1000 }
    expect(netSpreadPct(0, costs)).toBeCloseTo(-0.1, 12)
  })

  it('zero costs leave gross unchanged', () => {
    const costs: CostInputs = { lpFeePctTotal: 0, gasUsd: 0, impactPct: 0, notionalUsd: 25 }
    expect(netSpreadPct(2.5, costs)).toBe(2.5)
  })

  it('can go negative (costs exceed gross): 0.5 − 0.6 − 0.3 − 0.2 = −0.6', () => {
    const costs: CostInputs = { lpFeePctTotal: 0.6, gasUsd: 0.05, impactPct: 0.3, notionalUsd: 25 }
    expect(netSpreadPct(0.5, costs)).toBeCloseTo(-0.6, 12)
  })

  it('throws on non-positive notional', () => {
    expect(() => netSpreadPct(1, { lpFeePctTotal: 0, gasUsd: 0, impactPct: 0, notionalUsd: 0 })).toThrow(/notional/)
    expect(() => netSpreadPct(1, { lpFeePctTotal: 0, gasUsd: 0, impactPct: 0, notionalUsd: -25 })).toThrow(/notional/)
  })
})

describe('computeSurface', () => {
  const cleanValidity: ValidityResult = { valid: true, reasons: [] }
  const costs: CostInputs = { lpFeePctTotal: 0.6, gasUsd: 0.05, impactPct: 0.2, notionalUsd: 25 }

  it('clean inputs: gross and net computed, valid true, no reasons', () => {
    const r = computeSurface('v3-v4', 100, 101, costs, cleanValidity)
    expect(r.surface).toBe('v3-v4')
    expect(r.grossPct).toBeCloseTo(1, 9)
    expect(r.netPct).toBeCloseTo(1 - 0.6 - 0.2 - 0.2, 9)
    expect(r.valid).toBe(true)
    expect(r.reasons).toEqual([])
  })

  it('null legA → grossPct/netPct null, valid false, reason leg-a-missing', () => {
    const r = computeSurface('app-v4', null, 101, costs, cleanValidity)
    expect(r.grossPct).toBeNull()
    expect(r.netPct).toBeNull()
    expect(r.valid).toBe(false)
    expect(r.reasons).toContain('leg-a-missing')
  })

  it('null legB → grossPct/netPct null, valid false, reason leg-b-missing', () => {
    const r = computeSurface('app-v3', 100, null, costs, cleanValidity)
    expect(r.grossPct).toBeNull()
    expect(r.netPct).toBeNull()
    expect(r.valid).toBe(false)
    expect(r.reasons).toContain('leg-b-missing')
  })

  it('both legs null → both missing reasons present', () => {
    const r = computeSurface('app-v4', null, null, null, cleanValidity)
    expect(r.grossPct).toBeNull()
    expect(r.netPct).toBeNull()
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual(expect.arrayContaining(['leg-a-missing', 'leg-b-missing', 'costs-missing']))
  })

  it('null costs with both legs: grossPct computed, netPct null, valid false, reason costs-missing', () => {
    const r = computeSurface('v3-v4', 100, 101, null, cleanValidity)
    expect(r.grossPct).toBeCloseTo(1, 9)
    expect(r.netPct).toBeNull()
    expect(r.valid).toBe(false)
    expect(r.reasons).toContain('costs-missing')
  })

  it('merges validity reasons ahead of missing-leg reasons', () => {
    const invalid: ValidityResult = { valid: false, reasons: ['oracle-stale', 'app-disconnected'] }
    const r = computeSurface('app-v4', null, 101, costs, invalid)
    expect(r.reasons).toEqual(['oracle-stale', 'app-disconnected', 'leg-a-missing'])
    expect(r.valid).toBe(false)
  })

  it('invalid validity KILLS the signal but never adjusts the numbers (invariant 5)', () => {
    const invalid: ValidityResult = { valid: false, reasons: ['oracle-paused'] }
    const r = computeSurface('v3-v4', 100, 101, costs, invalid)
    expect(r.grossPct).toBeCloseTo(1, 9)
    expect(r.netPct).toBeCloseTo(0, 9)
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual(['oracle-paused'])
  })

  it('does not mutate the caller-supplied validity reasons array', () => {
    const validity: ValidityResult = { valid: false, reasons: ['oracle-stale'] }
    computeSurface('app-v4', null, null, null, validity)
    expect(validity.reasons).toEqual(['oracle-stale'])
  })
})

describe('computeSurface — corrupt-leg hardening (2026-07-15 critic gap)', () => {
  const cleanValidity: ValidityResult = { valid: true, reasons: [] }
  const costs = { lpFeePctTotal: 0.6, gasUsd: 0.02, impactPct: 0.6, notionalUsd: 10 }

  it.each([NaN, Infinity, -Infinity, 0, -5])('sell leg %p → invalid signal, null numbers, never NaN', (bad) => {
    const r = computeSurface('v3-v4', 100, bad, costs, cleanValidity)
    expect(r.grossPct).toBeNull()
    expect(r.netPct).toBeNull()
    expect(r.valid).toBe(false)
    expect(r.reasons).toContain('leg-b-invalid')
  })

  it.each([NaN, Infinity, 0, -1])('buy leg %p → invalid signal with leg-a-invalid', (bad) => {
    const r = computeSurface('v3-v4', bad, 100, costs, cleanValidity)
    expect(r.grossPct).toBeNull()
    expect(r.netPct).toBeNull()
    expect(r.valid).toBe(false)
    expect(r.reasons).toContain('leg-a-invalid')
  })

  it('non-finite cost fields → grossPct kept, netPct null, reason costs-invalid', () => {
    const r = computeSurface('v3-v4', 100, 101, { ...costs, impactPct: NaN }, cleanValidity)
    expect(r.grossPct).toBeCloseTo(1, 9)
    expect(r.netPct).toBeNull()
    expect(r.valid).toBe(false)
    expect(r.reasons).toContain('costs-invalid')
  })
})
