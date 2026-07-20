// src/connectors/reference-app.ts — ReferenceAppLegClient: the honest interim app leg.
//
// WHY THIS EXISTS (docs/decisions.md 2026-07-20 "reference mode"): the Robinhood individual
// account is pending review, so Agentic MCP OAuth cannot be provisioned and Robinhood offers
// NO sandbox. Owner directive: a *working* (not dead) app leg so Phase 2 proceeds — priced
// from REAL public equity data, honestly labeled, with orders hard-disabled.
//
// ZERO-MOCK POSTURE (hard rule 3, unbroken):
//   - price = REAL public NVDA equity data (Yahoo v8 chart, config.referenceEquity). On any
//     fetch/parse failure it reports disconnected with the real reason — it NEVER fabricates.
//   - session = the REAL market clock/calendar (src/util/market-calendar.ts).
//   - source is ALWAYS 'reference-feed' and executable is ALWAYS false — nothing downstream
//     may treat this as a tradable Robinhood execution quote.
//   - order methods THROW (ReferenceModeError). There are NO simulated fills anywhere. That is
//     the part of the zero-mock rule that protects real funds, and it is untouched.
//
// Flip to live: set MARIAN_APP_LEG_MODE=live → createAppLegClient() returns the real
// RobinhoodMcpClient instead (src/connectors/app-leg.ts).
import { config, type Config } from '../config.js'
import type { AppQuote, IMcpClient, McpToolMapping } from '../types.js'
import { usEquitySession } from '../util/market-calendar.js'

const FETCH_TIMEOUT_MS = 8_000

// A cached reference price is surfaced only while the last SUCCESSFUL fetch is recent. This
// is fetch-age, NOT data-age: during a closed market the data timestamp (regularMarketTime)
// is legitimately the last close and we still surface it — but if we simply cannot reach the
// feed for this long, the price is withheld (null) rather than shown as if current. The
// window is comfortably longer than the observe cadence (~15s) so a healthy loop always shows
// a price; only a persistently failing feed goes stale.
const REFERENCE_FETCH_STALE_MS = 10 * 60_000

/** Thrown by every order path in reference mode. There is no execution surface here. */
export class ReferenceModeError extends Error {
  constructor(
    message = 'reference app leg is read-only; connect the real Robinhood MCP to trade',
  ) {
    super(message)
    this.name = 'ReferenceModeError'
  }
}

export interface ReferenceQuote {
  /** regularMarketPrice — USD per share, > 0. */
  price: number
  /** regularMarketTime converted to unix ms (the data's "as of" time, not the fetch time). */
  dataTsMs: number
}

/**
 * PURE: extract (price, dataTsMs) from a Yahoo v8 chart response body. Throws a specific
 * Error on any malformed/empty/error shape — a bad payload must degrade to an honest
 * disconnected state, never a fabricated price. Unit-tested with explicit objects.
 */
export function parseYahooChart(body: unknown): ReferenceQuote {
  if (typeof body !== 'object' || body === null) throw new Error('response body is not a JSON object')
  const chart = (body as { chart?: unknown }).chart
  if (typeof chart !== 'object' || chart === null) throw new Error('response has no chart object')

  const err = (chart as { error?: unknown }).error
  if (err !== null && err !== undefined) {
    const description =
      typeof err === 'object' && err !== null && typeof (err as { description?: unknown }).description === 'string'
        ? (err as { description: string }).description
        : JSON.stringify(err)
    throw new Error(`chart.error present: ${description}`)
  }

  const result = (chart as { result?: unknown }).result
  if (!Array.isArray(result) || result.length === 0) throw new Error('chart.result is empty or missing')
  const meta = (result[0] as { meta?: unknown } | undefined)?.meta
  if (typeof meta !== 'object' || meta === null) throw new Error('chart.result[0].meta is missing')

  const price = (meta as { regularMarketPrice?: unknown }).regularMarketPrice
  const tsSec = (meta as { regularMarketTime?: unknown }).regularMarketTime
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
    throw new Error(`regularMarketPrice missing or non-positive: ${String(price)}`)
  }
  if (typeof tsSec !== 'number' || !Number.isFinite(tsSec) || tsSec <= 0) {
    throw new Error(`regularMarketTime missing or non-positive: ${String(tsSec)}`)
  }
  return { price, dataTsMs: Math.round(tsSec * 1000) }
}

export class ReferenceAppLegClient implements IMcpClient {
  private readonly cfg: Config
  private lastPrice: number | null = null
  private lastDataTsMs: number | null = null
  private lastFetchOkMs: number | null = null
  private lastError: string | null = null

  constructor(cfg: Config = config) {
    this.cfg = cfg
  }

  /**
   * Honest snapshot. source is ALWAYS 'reference-feed'; executable is ALWAYS false. Price is
   * surfaced only from a recent successful fetch (null if none yet, or if the feed has gone
   * stale). session comes from the real market calendar. Never fabricates.
   */
  status(): AppQuote {
    const now = Date.now()
    const fresh =
      this.lastFetchOkMs !== null && now - this.lastFetchOkMs <= REFERENCE_FETCH_STALE_MS
    const connected = fresh && this.lastPrice !== null
    return {
      status: connected ? 'connected' : 'disconnected',
      priceUsdPerShare: connected ? this.lastPrice : null,
      ts: connected ? this.lastDataTsMs : null,
      session: usEquitySession(now),
      detail: this.buildDetail(now, connected),
      source: 'reference-feed',
      executable: false, // reference is NEVER tradable — bright line, no exceptions
    }
  }

  /** No MCP tools exist in reference mode; discovery is a live-mode concept. */
  mapping(): McpToolMapping | null {
    return null
  }

  /**
   * ONE real fetch of config.referenceEquity. On success, caches (price, dataTs). On any
   * fetch/parse failure it records the real reason (status stays disconnected) AND rethrows,
   * so a startup caller learns the connect failed. Never fabricates a price.
   */
  async connect(): Promise<void> {
    try {
      const q = await this.fetchReference()
      this.recordSuccess(q)
    } catch (err) {
      this.recordFailure(err)
      throw new Error(`reference app leg connect failed: ${this.lastError}`, { cause: err })
    }
  }

  /**
   * Re-fetch (observe calls this each tick). Unlike connect(), a failure here is swallowed
   * into state and does NOT throw — a transient feed error must not kill the observe loop;
   * status() reports the real reason and withholds a fabricated price. The last good price is
   * retained until it ages past REFERENCE_FETCH_STALE_MS.
   */
  async refresh(): Promise<void> {
    try {
      const q = await this.fetchReference()
      this.recordSuccess(q)
    } catch (err) {
      this.recordFailure(err)
    }
  }

  // ---- order surface: hard-disabled, no simulated fills ----

  previewOrder(..._args: unknown[]): never {
    return this.guardedOrder()
  }

  placeOrder(..._args: unknown[]): never {
    return this.guardedOrder()
  }

  cancelOrder(..._args: unknown[]): never {
    return this.guardedOrder()
  }

  private guardedOrder(): never {
    throw new ReferenceModeError()
  }

  // ---- internals ----

  private async fetchReference(): Promise<ReferenceQuote> {
    const { baseUrl, symbol, provider } = this.cfg.referenceEquity
    const url = `${baseUrl}/${encodeURIComponent(symbol)}?interval=1d&range=1d`
    let res: Response
    try {
      res = await fetch(url, {
        headers: { 'user-agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(`reference feed (${provider} ${symbol}) unreachable: ${msg}`, { cause: err })
    }
    if (!res.ok) {
      throw new Error(`reference feed (${provider} ${symbol}) HTTP ${res.status} ${res.statusText}`)
    }
    let body: unknown
    try {
      body = await res.json()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(`reference feed (${provider} ${symbol}) returned non-JSON: ${msg}`, { cause: err })
    }
    return parseYahooChart(body)
  }

  private recordSuccess(q: ReferenceQuote): void {
    this.lastPrice = q.price
    this.lastDataTsMs = q.dataTsMs
    this.lastFetchOkMs = Date.now()
    this.lastError = null
  }

  private recordFailure(err: unknown): void {
    this.lastError = err instanceof Error ? err.message : String(err)
  }

  private buildDetail(now: number, connected: boolean): string {
    const { provider, symbol } = this.cfg.referenceEquity
    const tag = 'NON-EXECUTABLE (reference mode — connect the real Robinhood MCP to trade)'
    if (connected && this.lastDataTsMs !== null && this.lastFetchOkMs !== null) {
      const asOf = new Date(this.lastDataTsMs).toISOString()
      const fetchedAgoS = Math.round((now - this.lastFetchOkMs) / 1000)
      const errNote = this.lastError ? `; last refresh error: ${this.lastError}` : ''
      return `reference-feed ${symbol} via ${provider}, price as of ${asOf} (fetched ${fetchedAgoS}s ago); ${tag}${errNote}`
    }
    if (this.lastFetchOkMs === null) {
      const errNote = this.lastError ? ` (last error: ${this.lastError})` : ''
      return `reference-feed ${symbol} via ${provider}: no successful fetch yet${errNote}; ${tag}`
    }
    // Had a good fetch once, but it has aged past the stale window and refreshes are failing.
    const staleForS = Math.round((now - this.lastFetchOkMs) / 1000)
    const errNote = this.lastError ? `; last error: ${this.lastError}` : ''
    return `reference-feed ${symbol} via ${provider}: last good fetch ${staleForS}s ago is stale (> ${REFERENCE_FETCH_STALE_MS / 1000}s), price withheld${errNote}; ${tag}`
  }
}
