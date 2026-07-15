// Pure validity tests — explicit parameter values only, ZERO mocks.
// Thresholds mirror config/cap_schedule.yaml signal_validity:
//   oracle_max_age_s: 300, pool_quote_max_age_s: 5, app_quote_max_age_s: 10.
import { describe, expect, it } from 'vitest'
import { checkValidity } from '../src/engine/validity.js'
import type { ValidityInputs } from '../src/types.js'

const NOW_S = 1_752_600_000 // 2025-07-15-ish unix seconds; any fixed epoch works — the math is pure

function inputs(overrides: Partial<ValidityInputs> = {}): ValidityInputs {
  return {
    nowS: NOW_S,
    oracleUpdatedAt: NOW_S - 60,
    oraclePaused: false,
    oracleMaxAgeS: 300,
    poolQuoteTsMs: (NOW_S - 2) * 1000,
    poolQuoteMaxAgeS: 5,
    appQuoteTsMs: (NOW_S - 3) * 1000,
    appQuoteMaxAgeS: 10,
    appLegRequired: true,
    appConnected: true,
    ...overrides,
  }
}

describe('checkValidity — clean input', () => {
  it('passes with every leg fresh, oracle live, app connected', () => {
    const r = checkValidity(inputs())
    expect(r.valid).toBe(true)
    expect(r.reasons).toEqual([])
  })

  it('passes at exact boundary ages (age == max is NOT stale)', () => {
    const r = checkValidity(
      inputs({
        oracleUpdatedAt: NOW_S - 300, // exactly oracle_max_age_s
        poolQuoteTsMs: (NOW_S - 5) * 1000, // exactly pool_quote_max_age_s
        appQuoteTsMs: (NOW_S - 10) * 1000, // exactly app_quote_max_age_s
      }),
    )
    expect(r.valid).toBe(true)
    expect(r.reasons).toEqual([])
  })
})

describe('checkValidity — oracle', () => {
  it('oracle-stale fires when age exceeds oracleMaxAgeS by one second', () => {
    const r = checkValidity(inputs({ oracleUpdatedAt: NOW_S - 301 }))
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual(['oracle-stale'])
  })

  it('weekend rule emerges from feed age: Friday-close timestamp (~63h old) → oracle-stale', () => {
    // Feeds are 24/5; no calendar logic needed — a weekend-old update is just stale.
    const r = checkValidity(inputs({ oracleUpdatedAt: NOW_S - 63 * 3600 }))
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual(['oracle-stale'])
  })

  it('oracle-paused fires even when the feed is fresh', () => {
    const r = checkValidity(inputs({ oraclePaused: true }))
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual(['oracle-paused'])
  })
})

describe('checkValidity — pool quote', () => {
  it('pool-quote-missing when there is no pool read at all', () => {
    const r = checkValidity(inputs({ poolQuoteTsMs: null }))
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual(['pool-quote-missing'])
  })

  it('pool-quote-stale when the read is older than poolQuoteMaxAgeS', () => {
    const r = checkValidity(inputs({ poolQuoteTsMs: (NOW_S - 6) * 1000 }))
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual(['pool-quote-stale'])
  })

  it('sub-second ms precision: 5.5s old with 5s max is stale', () => {
    const r = checkValidity(inputs({ poolQuoteTsMs: NOW_S * 1000 - 5500 }))
    expect(r.reasons).toEqual(['pool-quote-stale'])
  })
})

describe('checkValidity — app leg', () => {
  it('app-quote-missing when required and absent', () => {
    const r = checkValidity(inputs({ appQuoteTsMs: null }))
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual(['app-quote-missing'])
  })

  it('app-quote-stale when required and older than appQuoteMaxAgeS', () => {
    const r = checkValidity(inputs({ appQuoteTsMs: (NOW_S - 11) * 1000 }))
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual(['app-quote-stale'])
  })

  it('app-disconnected when required and MCP is down (Phase 1 reality: no OAuth yet)', () => {
    const r = checkValidity(inputs({ appConnected: false, appQuoteTsMs: null }))
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual(['app-disconnected', 'app-quote-missing'])
  })

  it('app rules are skipped entirely when appLegRequired is false (surface v3-v4)', () => {
    const r = checkValidity(inputs({ appLegRequired: false, appConnected: false, appQuoteTsMs: null }))
    expect(r.valid).toBe(true)
    expect(r.reasons).toEqual([])
  })
})

describe('checkValidity — accumulation', () => {
  it('reports EVERY failing rule at once, not just the first', () => {
    const r = checkValidity(
      inputs({
        oracleUpdatedAt: NOW_S - 4000,
        oraclePaused: true,
        poolQuoteTsMs: null,
        appConnected: false,
        appQuoteTsMs: (NOW_S - 120) * 1000,
      }),
    )
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual([
      'oracle-stale',
      'oracle-paused',
      'pool-quote-missing',
      'app-disconnected',
      'app-quote-stale',
    ])
  })

  it('valid is exactly reasons.length === 0', () => {
    expect(checkValidity(inputs()).valid).toBe(true)
    expect(checkValidity(inputs({ oraclePaused: true })).valid).toBe(false)
  })
})

describe('checkValidity — clock-skew hardening (2026-07-15 critic gap)', () => {
  it('oracle timestamp from the future (beyond 5s tolerance) fires oracle-clock-skew', () => {
    const r = checkValidity(inputs({ oracleUpdatedAt: NOW_S + 60 }))
    expect(r.valid).toBe(false)
    expect(r.reasons).toContain('oracle-clock-skew')
  })

  it('future pool and app quotes fire their clock-skew reasons', () => {
    const r = checkValidity(
      inputs({ poolQuoteTsMs: (NOW_S + 60) * 1000, appQuoteTsMs: (NOW_S + 60) * 1000 }),
    )
    expect(r.valid).toBe(false)
    expect(r.reasons).toEqual(expect.arrayContaining(['pool-quote-clock-skew', 'app-quote-clock-skew']))
  })

  it('small skew within the 5s tolerance stays valid', () => {
    const r = checkValidity(inputs({ oracleUpdatedAt: NOW_S + 3 }))
    expect(r.valid).toBe(true)
  })
})
