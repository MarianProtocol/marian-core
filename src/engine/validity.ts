// PURE validity checks — no I/O, no clock access (caller supplies nowS), no imports beyond types.
// Contract: docs/architecture.md invariant 5 — validity KILLS a signal, it never adjusts it.
// Thresholds come from config/cap_schedule.yaml signal_validity via the caller.
import type { ValidityInputs, ValidityResult } from '../types.js'

/**
 * Evaluate every validity rule and return ALL reasons that fired (empty = clean signal).
 *
 * Rules (reason string in quotes):
 * - 'oracle-stale'       oracle age (nowS - oracleUpdatedAt) strictly greater than oracleMaxAgeS.
 *                        The weekend rule emerges here automatically: Chainlink stock feeds are
 *                        24/5, so a Friday-close timestamp ages past oracleMaxAgeS on its own —
 *                        no calendar logic, the reason is 'oracle-stale' either way.
 * - 'oracle-paused'      token.oraclePaused() — corporate-action flag.
 * - 'pool-quote-missing' no pool read at all (poolQuoteTsMs null).
 * - 'pool-quote-stale'   pool read older than poolQuoteMaxAgeS (ts is unix ms).
 * - 'app-disconnected'   app leg required but MCP is not connected.
 * - 'app-quote-missing'  app leg required but no app quote exists (appQuoteTsMs null).
 * - 'app-quote-stale'    app leg required and the app quote is older than appQuoteMaxAgeS.
 * App rules are skipped entirely when appLegRequired is false (surface v3-v4).
 *
 * Boundary: ages EQUAL to the max are still valid; only strictly greater is stale.
 *
 * Clock skew: a timestamp from the FUTURE (negative age beyond CLOCK_SKEW_TOLERANCE_S)
 * means somebody's clock is wrong — that is corrupt evidence, not a fresh signal, so it
 * fires 'oracle-clock-skew' / 'pool-quote-clock-skew' / 'app-quote-clock-skew'.
 */
const CLOCK_SKEW_TOLERANCE_S = 5

export function checkValidity(v: ValidityInputs): ValidityResult {
  const reasons: string[] = []

  const oracleAgeS = v.nowS - v.oracleUpdatedAt
  if (oracleAgeS > v.oracleMaxAgeS) reasons.push('oracle-stale')
  if (oracleAgeS < -CLOCK_SKEW_TOLERANCE_S) reasons.push('oracle-clock-skew')
  if (v.oraclePaused) reasons.push('oracle-paused')

  if (v.poolQuoteTsMs === null) {
    reasons.push('pool-quote-missing')
  } else {
    const poolAgeS = v.nowS - v.poolQuoteTsMs / 1000
    if (poolAgeS > v.poolQuoteMaxAgeS) reasons.push('pool-quote-stale')
    if (poolAgeS < -CLOCK_SKEW_TOLERANCE_S) reasons.push('pool-quote-clock-skew')
  }

  if (v.appLegRequired) {
    if (!v.appConnected) reasons.push('app-disconnected')
    if (v.appQuoteTsMs === null) {
      reasons.push('app-quote-missing')
    } else {
      const appAgeS = v.nowS - v.appQuoteTsMs / 1000
      if (appAgeS > v.appQuoteMaxAgeS) reasons.push('app-quote-stale')
      if (appAgeS < -CLOCK_SKEW_TOLERANCE_S) reasons.push('app-quote-clock-skew')
    }
  }

  return { valid: reasons.length === 0, reasons }
}
