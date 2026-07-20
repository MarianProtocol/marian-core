// src/util/market-calendar.ts — PURE US-equity session calendar. No I/O, no fabrication.
//
// The only external input is `nowMs` (a unix-ms instant) and an optional caller-supplied
// halt flag. Everything else is derived from real wall-clock rules:
//   - America/New_York wall time via Intl.DateTimeFormat (no DST guesswork: the ICU tz
//     database resolves EST/EDT for us — verified live 2026-07-20 across both offsets).
//   - Regular session 09:30–16:00 ET, Mon–Fri.
//   - Extended (pre 04:00–09:30 + post 16:00–20:00 ET), Mon–Fri.
//   - Weekends and the 2026 US market holidays → closed.
//
// A halt CANNOT be inferred from a clock. usEquitySession() returns 'halted' ONLY when a
// caller passes halted=true (e.g. a real corporate-action / trading-halt signal from the
// app leg). It never guesses one.
import type { AppSession } from '../types.js'

/**
 * NYSE / Nasdaq full-day market holidays for 2026, as America/New_York local dates
 * ('YYYY-MM-DD'). Independence Day (Jul 4) falls on a Saturday in 2026, so the market
 * closes on the observed weekday, Friday Jul 3 — Jul 4 itself is already a weekend-closed
 * day. Exported so callers can explain/annotate a 'closed' reason.
 */
export const US_MARKET_HOLIDAYS_2026: ReadonlySet<string> = new Set([
  '2026-01-01', // New Year's Day (Thu)
  '2026-01-19', // Martin Luther King Jr. Day (3rd Mon of Jan)
  '2026-02-16', // Washington's Birthday / Presidents' Day (3rd Mon of Feb)
  '2026-04-03', // Good Friday
  '2026-05-25', // Memorial Day (last Mon of May)
  '2026-06-19', // Juneteenth National Independence Day (Fri)
  '2026-07-03', // Independence Day observed (Jul 4 is Sat)
  '2026-09-07', // Labor Day (1st Mon of Sep)
  '2026-11-26', // Thanksgiving Day (4th Thu of Nov)
  '2026-12-25', // Christmas Day (Fri)
])

// Minutes-of-day boundaries (ET). Half-open intervals: the open edge is IN the session,
// the close edge starts the next state (09:30 is regular; 16:00 is post-market extended;
// 20:00 is closed; 04:00 is pre-market extended; 03:59 is closed).
const REGULAR_OPEN_MIN = 9 * 60 + 30 // 570
const REGULAR_CLOSE_MIN = 16 * 60 // 960
const EXT_OPEN_MIN = 4 * 60 // 240  (pre-market start)
const EXT_CLOSE_MIN = 20 * 60 // 1200 (post-market end)

// One shared formatter (observe calls the session fn every tick). hourCycle 'h23' pins the
// hour field to 00–23 so midnight is 00, never 24.
const ET_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hourCycle: 'h23',
})

export interface EtWallClock {
  /** America/New_York local calendar date, 'YYYY-MM-DD'. */
  date: string
  /** Short weekday name in en-US ('Mon'…'Sun'). */
  weekday: string
  /** Minutes since ET local midnight (hour*60 + minute). */
  minutesOfDay: number
  isWeekend: boolean
  isHoliday: boolean
}

/** PURE: resolve a unix-ms instant to America/New_York wall-clock components. */
export function etWallClock(nowMs: number): EtWallClock {
  if (!Number.isFinite(nowMs)) {
    throw new Error(`etWallClock: nowMs must be a finite unix-ms number, got ${nowMs}`)
  }
  const parts = ET_FORMAT.formatToParts(new Date(nowMs))
  const get = (type: Intl.DateTimeFormatPartTypes): string => {
    const part = parts.find((p) => p.type === type)
    if (!part) throw new Error(`etWallClock: Intl produced no '${type}' part for America/New_York`)
    return part.value
  }
  const year = get('year')
  const month = get('month')
  const day = get('day')
  const weekday = get('weekday')
  const hour = Number(get('hour'))
  const minute = Number(get('minute'))
  const date = `${year}-${month}-${day}`
  return {
    date,
    weekday,
    minutesOfDay: hour * 60 + minute,
    isWeekend: weekday === 'Sat' || weekday === 'Sun',
    isHoliday: US_MARKET_HOLIDAYS_2026.has(date),
  }
}

/**
 * PURE: classify a unix-ms instant into a US-equity trading session.
 *
 * - halted=true → 'halted' (caller-asserted; NEVER inferred from the clock).
 * - weekend or 2026 US market holiday → 'closed'.
 * - 09:30–16:00 ET → 'regular'.
 * - 04:00–09:30 or 16:00–20:00 ET → 'extended-overnight'.
 * - otherwise → 'closed'.
 *
 * Never returns 'unknown' — the clock is always knowable; 'unknown' is reserved for a
 * connector that has no session information at all.
 */
export function usEquitySession(nowMs: number, halted = false): AppSession {
  if (halted) return 'halted'
  const w = etWallClock(nowMs)
  if (w.isWeekend || w.isHoliday) return 'closed'
  const m = w.minutesOfDay
  if (m >= REGULAR_OPEN_MIN && m < REGULAR_CLOSE_MIN) return 'regular'
  if ((m >= EXT_OPEN_MIN && m < REGULAR_OPEN_MIN) || (m >= REGULAR_CLOSE_MIN && m < EXT_CLOSE_MIN)) {
    return 'extended-overnight'
  }
  return 'closed'
}
