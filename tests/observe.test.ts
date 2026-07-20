// tests/observe.test.ts — PURE tests of the observe cost model + hardening (ZERO mocks,
// explicit values only). Covers the 2026-07-20 review fixes wired into observe.ts:
//   #1 fee-EXCLUSIVE impact (no LP-fee double count), single fee term
//   #2 the v3↔v4 SELL leg costed with a token→USDG SELL sim (not a second buy sim)
//   app-reference-nonexecutable: real numbers but never valid/green
//   #11 capped-exponential backoff schedule
import { describe, expect, it } from 'vitest'
import {
  appChainCostInputs,
  backoffMs,
  buildAppSurface,
  computeAllSurfaces,
  estimateGasUsd,
  v3v4CostInputs,
  type SurfaceInputs,
} from '../src/service/observe.js'
import { feeExclusiveImpactPct, netSpreadPct } from '../src/engine/spread.js'
import type {
  AppQuote,
  ChainSnapshot,
  PoolQuote,
  PoolQuoteSim,
  ValidityResult,
} from '../src/types.js'

// ---- tiny explicit factories (only the fields the math reads need to be meaningful) ----

function sim(impactPctInclFee: number, tokenOut = 0.047): PoolQuoteSim {
  return { usdgIn: 10, tokenOut, effPriceUsdgPerToken: 10 / tokenOut, impactPctInclFee }
}

function poolQuote(
  venue: 'uniswap-v3' | 'uniswap-v4',
  spot: number,
  s: PoolQuoteSim | null,
  ts: number,
  feePpm = 3000,
): PoolQuote {
  return {
    venue,
    spotUsdgPerRawToken: spot,
    sim: s,
    simError: s === null ? 'quoter returned amountOut=0' : null,
    feePpm,
    block: 12_345_678,
    ts,
  }
}

const CLEAN: ValidityResult = { valid: true, reasons: [] }

// ===========================================================================
// #1 + #2 — v3↔v4 cost inputs: fee-exclusive impact, single fee term, SELL sim
// ===========================================================================

describe('v3v4CostInputs (#1 fee-exclusive impact, #2 sell-side sim)', () => {
  // v3 BUY sim impact 0.48% (incl 0.30% fee) → 0.18% pure; v4 SELL sim impact 0.35% → 0.05% pure.
  const buy = sim(0.48)
  const sell = sim(0.35)

  it('lpFeePctTotal is the single fee term = both pools LP fees (0.30% + 0.30% = 0.60%)', () => {
    const c = v3v4CostInputs(buy, 3000, sell, 3000, 0.02, 10)
    expect(c.lpFeePctTotal).toBeCloseTo(0.6, 12)
  })

  it('impact is fee-EXCLUSIVE: strips each pools fee, then sums (0.18 + 0.05 = 0.23) — no double count', () => {
    const c = v3v4CostInputs(buy, 3000, sell, 3000, 0.02, 10)
    expect(c.impactPct).toBeCloseTo(0.23, 12)
    // The exact fee-exclusive contributions of each leg.
    expect(c.impactPct).toBeCloseTo(
      feeExclusiveImpactPct(0.48, 3000) + feeExclusiveImpactPct(0.35, 3000),
      12,
    )
  })

  it('the SELL leg uses the SELL sim, not a second buy sim (0.23 not 0.36)', () => {
    const c = v3v4CostInputs(buy, 3000, sell, 3000, 0.02, 10)
    // A regression that costed both legs with the buy sim would give 0.18 + 0.18 = 0.36.
    const doubleBuy = feeExclusiveImpactPct(0.48, 3000) * 2
    expect(c.impactPct).not.toBeCloseTo(doubleBuy, 6)
    expect(c.impactPct).toBeCloseTo(0.23, 12)
  })

  it('the OLD double-counting model overstated cost by exactly the two LP fees', () => {
    const c = v3v4CostInputs(buy, 3000, sell, 3000, 0.02, 10)
    // Old (buggy) total non-gas cost: lpFee 0.60 + fee-INCLUSIVE buy sim twice (0.48 + 0.48).
    const oldNonGas = 0.6 + 0.48 + 0.48
    // New total non-gas cost: lpFee 0.60 + fee-exclusive (0.18 + 0.05).
    const newNonGas = c.lpFeePctTotal + c.impactPct
    expect(newNonGas).toBeCloseTo(0.83, 12)
    // The improvement is the double-counted fees plus the buy→sell sim correction.
    expect(oldNonGas - newNonGas).toBeGreaterThan(0.6) // at least the two double-counted fees
  })

  it('passes gasUsd and notionalUsd through unchanged', () => {
    const c = v3v4CostInputs(buy, 3000, sell, 3000, 0.017, 10)
    expect(c.gasUsd).toBe(0.017)
    expect(c.notionalUsd).toBe(10)
  })
})

// ===========================================================================
// app↔chain cost inputs: one AMM leg (0.30%) + app-side fee (0 for now)
// ===========================================================================

describe('appChainCostInputs (one AMM leg + app fee)', () => {
  it('fee = one AMM LP fee (0.30%) + app fee (0); impact = one leg fee-exclusive', () => {
    const c = appChainCostInputs(sim(0.41), 3000, 0, 0.01, 10)
    expect(c.lpFeePctTotal).toBeCloseTo(0.3, 12)
    expect(c.impactPct).toBeCloseTo(feeExclusiveImpactPct(0.41, 3000), 12) // 0.11
    expect(c.gasUsd).toBe(0.01)
    expect(c.notionalUsd).toBe(10)
  })

  it('a nonzero app fee adds on top of the AMM leg fee', () => {
    const c = appChainCostInputs(sim(0.41), 3000, 0.05, 0.01, 10)
    expect(c.lpFeePctTotal).toBeCloseTo(0.35, 12)
  })
})

// ===========================================================================
// gas estimate — per-swap fallback, round-trip vs single leg
// ===========================================================================

describe('estimateGasUsd (per-swap fallback)', () => {
  it('null ethUsd → flat fallback: 2 swaps = $0.02 (round trip), 1 swap = $0.01 (single leg)', () => {
    expect(estimateGasUsd(10_000_000n, null, 2)).toBeCloseTo(0.02, 12)
    expect(estimateGasUsd(10_000_000n, null, 1)).toBeCloseTo(0.01, 12)
    expect(estimateGasUsd(10_000_000n, null)).toBeCloseTo(0.02, 12) // default 2 swaps
  })

  it('with an ethUsd price, scales with gas price, swaps, and 300k units/swap', () => {
    // 0.01 gwei = 1e7 wei; 300k gas * 2 swaps = 6e5; at $3300/ETH.
    const g = estimateGasUsd(10_000_000n, 3300, 2)
    expect(g).toBeCloseTo((1e7 / 1e18) * 300_000 * 2 * 3300, 12)
  })
})

// ===========================================================================
// #11 — capped exponential backoff schedule
// ===========================================================================

describe('backoffMs (#11 capped exponential, reset on success)', () => {
  it('defaults (base 15s, cap 120s): 1→15s, 2→30s, 3→60s, 4→120s, 5+→120s', () => {
    expect(backoffMs(1)).toBe(15_000)
    expect(backoffMs(2)).toBe(30_000)
    expect(backoffMs(3)).toBe(60_000)
    expect(backoffMs(4)).toBe(120_000)
    expect(backoffMs(5)).toBe(120_000) // 240s grown, capped at 120s
    expect(backoffMs(9)).toBe(120_000)
  })

  it('a healthy loop (failures ≤ 0) waits the normal base interval', () => {
    expect(backoffMs(0)).toBe(15_000)
    expect(backoffMs(-3)).toBe(15_000)
  })

  it('honors a custom base and cap', () => {
    expect(backoffMs(1, 5_000, 40_000)).toBe(5_000)
    expect(backoffMs(2, 5_000, 40_000)).toBe(10_000)
    expect(backoffMs(4, 5_000, 40_000)).toBe(40_000) // 40s grown == cap
    expect(backoffMs(5, 5_000, 40_000)).toBe(40_000) // 80s grown, capped
  })
})

// ===========================================================================
// app-reference-nonexecutable rule (buildAppSurface): REAL numbers, valid=false
// ===========================================================================

describe('buildAppSurface (reference feed: real numbers, never valid/green)', () => {
  it('price present + non-executable: REAL gross/net computed, but valid=false + reason', () => {
    // legA = chain per share 200, legB = app price 205 → gross (205/200-1)*100 = +2.5%.
    const r = buildAppSurface('app-v4', 205, false, 200, sim(0.41), 3000, 0.01, 10, CLEAN)
    expect(r.grossPct).toBeCloseTo(2.5, 9) // a REAL number, not null
    // net = 2.5 − 0.30 fee − 0.11 impact − (0.01/10*100)=0.1 gas = 1.99
    expect(r.netPct).toBeCloseTo(2.5 - 0.3 - feeExclusiveImpactPct(0.41, 3000) - 0.1, 9)
    expect(r.valid).toBe(false) // forced, even though validity was clean
    expect(r.reasons).toContain('app-reference-nonexecutable')
  })

  it('forces invalid even when the AMM sim is missing (gross still shown, net null)', () => {
    const r = buildAppSurface('app-v3', 205, false, 200, null, 3000, 0.01, 10, CLEAN)
    expect(r.grossPct).toBeCloseTo(2.5, 9)
    expect(r.netPct).toBeNull() // no sim → costs null
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual(expect.arrayContaining(['costs-missing', 'app-reference-nonexecutable']))
  })

  it('price null → leg-b-missing, numbers null; validity carries app-quote-missing', () => {
    const validity: ValidityResult = { valid: false, reasons: ['app-disconnected', 'app-quote-missing'] }
    const r = buildAppSurface('app-v4', null, false, 200, sim(0.41), 3000, 0.01, 10, validity)
    expect(r.grossPct).toBeNull()
    expect(r.netPct).toBeNull()
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual(expect.arrayContaining(['app-quote-missing', 'leg-b-missing']))
    // a null-price surface is NOT tagged nonexecutable — the missing-quote reason already kills it
    expect(r.reasons).not.toContain('app-reference-nonexecutable')
  })

  it('does not double-append the nonexecutable reason if validity already carries it', () => {
    const validity: ValidityResult = { valid: false, reasons: ['app-reference-nonexecutable'] }
    const r = buildAppSurface('app-v4', 205, false, 200, sim(0.41), 3000, 0.01, 10, validity)
    expect(r.reasons.filter((x) => x === 'app-reference-nonexecutable')).toHaveLength(1)
  })

  it('EXECUTABLE quote (future live path) is NOT force-invalidated — bright line only bites reference', () => {
    const r = buildAppSurface('app-v4', 205, true, 200, sim(0.41), 3000, 0.01, 10, CLEAN)
    expect(r.valid).toBe(true) // a real executable quote with clean validity may be green
    expect(r.reasons).not.toContain('app-reference-nonexecutable')
  })
})

// ===========================================================================
// computeAllSurfaces — integration of one tick's synthetic live readings
// ===========================================================================

describe('computeAllSurfaces (three surfaces from one tick)', () => {
  const NOW_S = 1_800_000_000
  const NOW_MS = NOW_S * 1000

  function snapshot(): ChainSnapshot {
    return {
      block: 12_345_678,
      blockTs: NOW_S,
      gasPriceWei: 10_000_000n, // 0.01 gwei
      oracle: {
        feed: '0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15',
        priceUsdPerShare: 212.3,
        answerRaw: 21_230_000_000n,
        updatedAt: NOW_S - 60, // fresh (< 300s)
        ageSeconds: 60,
        paused: false,
      },
      multiplier: { raw: 10n ** 18n, value: 1, pending: null }, // 1.0 → per-share == spot
    }
  }

  function referenceApp(price: number | null): AppQuote {
    return {
      status: price === null ? 'disconnected' : 'connected',
      priceUsdPerShare: price,
      ts: price === null ? null : (NOW_S - 2) * 1000,
      session: 'closed',
      detail: 'reference-feed NVDA (test)',
      source: 'reference-feed',
      executable: false,
    }
  }

  const limits = { oracleMaxAgeS: 300, poolQuoteMaxAgeS: 5, appQuoteMaxAgeS: 10 }

  function baseInputs(overrides: Partial<SurfaceInputs> = {}): SurfaceInputs {
    return {
      snap: snapshot(),
      v3Buy: poolQuote('uniswap-v3', 212.0, sim(0.48), NOW_MS - 1000),
      v4Buy: poolQuote('uniswap-v4', 212.5, sim(0.5), NOW_MS - 1000),
      v4Sell: poolQuote('uniswap-v4', 212.5, sim(0.35), NOW_MS - 1000),
      app: referenceApp(205),
      notionalUsd: 10,
      nowS: NOW_S,
      limits,
      ...overrides,
    }
  }

  it('v3↔v4 is fully live and green when fresh; net uses fee-exclusive buy+sell impact', () => {
    const c = computeAllSurfaces(baseInputs())
    expect(c.v3v4.valid).toBe(true)
    expect(c.v3v4.grossPct).toBeCloseTo((212.5 / 212.0 - 1) * 100, 9)
    // net = gross − 0.60 fee − (0.18 + 0.05) impact − (0.02/10*100)=0.2 gas
    const expectedCosts = {
      lpFeePctTotal: 0.6,
      gasUsd: 0.02,
      impactPct: feeExclusiveImpactPct(0.48, 3000) + feeExclusiveImpactPct(0.35, 3000),
      notionalUsd: 10,
    }
    expect(c.v3v4.netPct).toBeCloseTo(netSpreadPct(c.v3v4.grossPct!, expectedCosts), 9)
    expect(c.gasUsd).toBeCloseTo(0.02, 12) // round-trip gas at the top of the ledger line
  })

  it('app surfaces carry REAL gross numbers but are forced non-executable/invalid', () => {
    const c = computeAllSurfaces(baseInputs())
    for (const s of [c.appV4, c.appV3]) {
      expect(typeof s.grossPct).toBe('number') // real number, computed from the reference price
      expect(s.valid).toBe(false)
      expect(s.reasons).toContain('app-reference-nonexecutable')
    }
    // orientation check: app-v4 legA = v4 per-share (212.5), legB = app 205.
    expect(c.appV4.grossPct).toBeCloseTo((205 / 212.5 - 1) * 100, 9)
    expect(c.appV3.grossPct).toBeCloseTo((205 / 212.0 - 1) * 100, 9)
  })

  it('no app price → app surfaces null + app-quote-missing (never fabricated)', () => {
    const c = computeAllSurfaces(baseInputs({ app: referenceApp(null) }))
    for (const s of [c.appV4, c.appV3]) {
      expect(s.grossPct).toBeNull()
      expect(s.netPct).toBeNull()
      expect(s.valid).toBe(false)
      expect(s.reasons).toContain('app-quote-missing')
    }
    // the fully-live v3↔v4 surface is unaffected by a missing app leg
    expect(c.v3v4.valid).toBe(true)
  })

  it('missing v4 SELL quote kills v3↔v4 with sim-unavailable (costs null, net null)', () => {
    const c = computeAllSurfaces(baseInputs({ v4Sell: null }))
    expect(c.v3v4.valid).toBe(false)
    expect(c.v3v4.reasons).toContain('sim-unavailable')
    expect(c.v3v4.grossPct).not.toBeNull() // gross still reported
    expect(c.v3v4.netPct).toBeNull()
  })

  it('a stale pool read invalidates v3↔v4 (oldest leg governs staleness)', () => {
    const c = computeAllSurfaces(
      baseInputs({ v4Sell: poolQuote('uniswap-v4', 212.5, sim(0.35), NOW_MS - 9000) }),
    )
    expect(c.v3v4.reasons).toContain('pool-quote-stale')
    expect(c.v3v4.valid).toBe(false)
  })
})
