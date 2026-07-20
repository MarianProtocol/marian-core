// tests/reference-app.test.ts — reference app leg (interim, non-executable).
// PURE tests use explicit UTC instants / explicit objects (ZERO mocks). The LIVE test fetches
// a REAL NVDA price from the real reference feed (config.referenceEquity) — no fixtures, no
// stubs; if the feed is unreachable the live test fails, and that is the correct signal.
import { describe, expect, it } from 'vitest'
import { config } from '../src/config.js'
import { createAppLegClient } from '../src/connectors/app-leg.js'
import {
  parseYahooChart,
  ReferenceAppLegClient,
  ReferenceModeError,
} from '../src/connectors/reference-app.js'
import {
  US_MARKET_HOLIDAYS_2026,
  etWallClock,
  usEquitySession,
} from '../src/util/market-calendar.js'

// ---------------------------------------------------------------------------
// PURE: market calendar — explicit UTC instants.
// 2026-07-20 is a Monday in EDT (UTC-4); 2026-01-19 (MLK) is EST (UTC-5). Both offsets are
// exercised so the DST handling is real, not assumed.
// ---------------------------------------------------------------------------

describe('usEquitySession — session states (explicit UTC instants)', () => {
  it('regular: Mon 2026-07-20 14:00 ET (18:00Z)', () => {
    expect(usEquitySession(Date.UTC(2026, 6, 20, 18, 0, 0))).toBe('regular')
  })

  it('pre-market extended: Mon 07:00 ET (11:00Z)', () => {
    expect(usEquitySession(Date.UTC(2026, 6, 20, 11, 0, 0))).toBe('extended-overnight')
  })

  it('post-market extended: Mon 18:00 ET (22:00Z)', () => {
    expect(usEquitySession(Date.UTC(2026, 6, 20, 22, 0, 0))).toBe('extended-overnight')
  })

  it('closed overnight: Mon 02:00 ET (06:00Z)', () => {
    expect(usEquitySession(Date.UTC(2026, 6, 20, 6, 0, 0))).toBe('closed')
  })

  it('weekend: Sat 2026-07-18 12:00 ET (16:00Z) → closed', () => {
    expect(usEquitySession(Date.UTC(2026, 6, 18, 16, 0, 0))).toBe('closed')
  })

  it('holiday overrides a regular-hours instant: Independence observed Fri 2026-07-03 noon ET → closed', () => {
    // noon ET on a would-be regular weekday, but it is a market holiday.
    expect(usEquitySession(Date.UTC(2026, 6, 3, 16, 0, 0))).toBe('closed')
  })

  it('winter holiday with EST offset: MLK Mon 2026-01-19 noon ET (17:00Z) → closed', () => {
    expect(usEquitySession(Date.UTC(2026, 0, 19, 17, 0, 0))).toBe('closed')
  })

  it("halt is caller-asserted only: halted=true → 'halted' even during regular hours", () => {
    expect(usEquitySession(Date.UTC(2026, 6, 20, 18, 0, 0), true)).toBe('halted')
  })
})

describe('usEquitySession — half-open session boundaries (Mon 2026-07-20, EDT)', () => {
  it('09:30 ET exactly → regular (open edge is in-session)', () => {
    expect(usEquitySession(Date.UTC(2026, 6, 20, 13, 30, 0))).toBe('regular')
  })
  it('09:29 ET → extended (one minute before the open)', () => {
    expect(usEquitySession(Date.UTC(2026, 6, 20, 13, 29, 0))).toBe('extended-overnight')
  })
  it('15:59 ET → regular (still inside)', () => {
    expect(usEquitySession(Date.UTC(2026, 6, 20, 19, 59, 0))).toBe('regular')
  })
  it('16:00 ET exactly → extended (post-market begins)', () => {
    expect(usEquitySession(Date.UTC(2026, 6, 20, 20, 0, 0))).toBe('extended-overnight')
  })
  it('04:00 ET exactly → extended (pre-market begins)', () => {
    expect(usEquitySession(Date.UTC(2026, 6, 20, 8, 0, 0))).toBe('extended-overnight')
  })
  it('03:59 ET → closed (one minute before pre-market)', () => {
    expect(usEquitySession(Date.UTC(2026, 6, 20, 7, 59, 0))).toBe('closed')
  })
  it('19:59 ET → extended (still inside post-market)', () => {
    expect(usEquitySession(Date.UTC(2026, 6, 20, 23, 59, 0))).toBe('extended-overnight')
  })
  it('20:00 ET exactly → closed (post-market ends)', () => {
    // 20:00 EDT on Jul 20 == 00:00Z on Jul 21.
    expect(usEquitySession(Date.UTC(2026, 6, 21, 0, 0, 0))).toBe('closed')
  })
})

describe('etWallClock', () => {
  it('resolves ET local date + minutes across DST (EDT)', () => {
    const w = etWallClock(Date.UTC(2026, 6, 20, 18, 0, 0))
    expect(w.date).toBe('2026-07-20')
    expect(w.weekday).toBe('Mon')
    expect(w.minutesOfDay).toBe(14 * 60) // 14:00 ET
    expect(w.isWeekend).toBe(false)
    expect(w.isHoliday).toBe(false)
  })

  it('flags a weekend and a holiday', () => {
    expect(etWallClock(Date.UTC(2026, 6, 18, 16, 0, 0)).isWeekend).toBe(true)
    expect(etWallClock(Date.UTC(2026, 6, 3, 16, 0, 0)).isHoliday).toBe(true)
  })

  it('throws on a non-finite instant', () => {
    expect(() => etWallClock(Number.NaN)).toThrow(/finite/)
  })
})

describe('US_MARKET_HOLIDAYS_2026', () => {
  it('has exactly the 10 NYSE full-day closures', () => {
    expect(US_MARKET_HOLIDAYS_2026.size).toBe(10)
  })
  it('includes the observed Independence Day (Jul 3), not the Saturday Jul 4', () => {
    expect(US_MARKET_HOLIDAYS_2026.has('2026-07-03')).toBe(true)
    expect(US_MARKET_HOLIDAYS_2026.has('2026-07-04')).toBe(false)
  })
  it('includes New Year, MLK, Presidents, Good Friday, Juneteenth, Christmas', () => {
    for (const d of ['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-06-19', '2026-12-25']) {
      expect(US_MARKET_HOLIDAYS_2026.has(d)).toBe(true)
    }
  })
})

// ---------------------------------------------------------------------------
// PURE: parseYahooChart — explicit objects.
// ---------------------------------------------------------------------------

describe('parseYahooChart', () => {
  it('extracts price + ms timestamp from a well-formed body', () => {
    const body = {
      chart: { result: [{ meta: { regularMarketPrice: 202.81, regularMarketTime: 1784318401 } }], error: null },
    }
    expect(parseYahooChart(body)).toEqual({ price: 202.81, dataTsMs: 1784318401000 })
  })

  it('throws on a chart.error payload (surfaces the description)', () => {
    const body = { chart: { result: null, error: { code: 'Not Found', description: 'No data found, symbol may be delisted' } } }
    expect(() => parseYahooChart(body)).toThrow(/No data found/)
  })

  it('throws on empty result', () => {
    expect(() => parseYahooChart({ chart: { result: [], error: null } })).toThrow(/result is empty/)
  })

  it('throws on missing meta', () => {
    expect(() => parseYahooChart({ chart: { result: [{}] } })).toThrow(/meta is missing/)
  })

  it('throws on non-positive / missing price', () => {
    const t = (p: unknown) =>
      parseYahooChart({ chart: { result: [{ meta: { regularMarketPrice: p, regularMarketTime: 1784318401 } }] } })
    expect(() => t(0)).toThrow(/regularMarketPrice/)
    expect(() => t(-5)).toThrow(/regularMarketPrice/)
    expect(() => t('202.81')).toThrow(/regularMarketPrice/)
    expect(() => t(undefined)).toThrow(/regularMarketPrice/)
  })

  it('throws on missing / invalid timestamp', () => {
    expect(() =>
      parseYahooChart({ chart: { result: [{ meta: { regularMarketPrice: 202.81 } }] } }),
    ).toThrow(/regularMarketTime/)
  })

  it('throws on a non-object body', () => {
    expect(() => parseYahooChart(null)).toThrow(/not a JSON object/)
    expect(() => parseYahooChart('nope')).toThrow(/not a JSON object/)
  })
})

// ---------------------------------------------------------------------------
// Order surface: hard-disabled (no simulated fills).
// ---------------------------------------------------------------------------

describe('ReferenceAppLegClient — order surface throws', () => {
  const client = new ReferenceAppLegClient(config)

  it('previewOrder / placeOrder / cancelOrder all throw ReferenceModeError', () => {
    expect(() => client.previewOrder({ symbol: 'NVDA', qty: 1 })).toThrow(ReferenceModeError)
    expect(() => client.placeOrder({ symbol: 'NVDA', qty: 1 })).toThrow(ReferenceModeError)
    expect(() => client.cancelOrder('order-123')).toThrow(ReferenceModeError)
    expect(() => client.placeOrder()).toThrow(/read-only; connect the real Robinhood MCP to trade/)
  })

  it('mapping() is null (no MCP tools in reference mode)', () => {
    expect(client.mapping()).toBeNull()
  })

  it('status() before any fetch is disconnected, non-executable, reference-feed, price null', () => {
    const fresh = new ReferenceAppLegClient(config)
    const s = fresh.status()
    expect(s.status).toBe('disconnected')
    expect(s.source).toBe('reference-feed')
    expect(s.executable).toBe(false)
    expect(s.priceUsdPerShare).toBeNull()
    expect(s.ts).toBeNull()
    // session is still computed from the real clock even before any fetch.
    expect(['regular', 'extended-overnight', 'closed', 'halted']).toContain(s.session)
  })
})

describe('createAppLegClient — factory selects by mode', () => {
  it("returns a ReferenceAppLegClient when appLegMode is 'reference'", () => {
    const c = createAppLegClient({ ...config, appLegMode: 'reference' })
    expect(c).toBeInstanceOf(ReferenceAppLegClient)
  })
})

// ---------------------------------------------------------------------------
// LIVE: real reference feed. Tolerant of a closed market (price may be last close).
// ---------------------------------------------------------------------------

describe('ReferenceAppLegClient — LIVE reference fetch', () => {
  it(
    'connect()+status() returns a real NVDA price in (50, 5000), source reference-feed, non-executable',
    { timeout: 30_000 },
    async () => {
      const client = new ReferenceAppLegClient(config)
      await client.connect()
      const s = client.status()

      expect(s.status).toBe('connected')
      expect(s.source).toBe('reference-feed')
      expect(s.executable).toBe(false) // reference is NEVER tradable
      expect(s.priceUsdPerShare).not.toBeNull()
      expect(s.priceUsdPerShare!).toBeGreaterThan(50)
      expect(s.priceUsdPerShare!).toBeLessThan(5000)
      expect(s.ts).not.toBeNull()
      expect(s.ts!).toBeGreaterThan(1_700_000_000_000) // unix ms, post-2023
      expect(['regular', 'extended-overnight', 'closed']).toContain(s.session)

      // refresh() re-fetches and keeps the same honest posture.
      await client.refresh()
      const s2 = client.status()
      expect(s2.priceUsdPerShare!).toBeGreaterThan(50)
      expect(s2.executable).toBe(false)
    },
  )

  it('order paths still throw after a successful live connect', async () => {
    const client = new ReferenceAppLegClient(config)
    await client.connect()
    expect(() => client.placeOrder({ symbol: config.referenceEquity.symbol, qty: 1 })).toThrow(ReferenceModeError)
  })
})
