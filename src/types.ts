// Frozen cross-team contract (docs/architecture.md). Changes require a docs/decisions.md entry.

export type Hex = `0x${string}`
export type Surface = 'app-v4' | 'app-v3' | 'v3-v4'

// ---- Chain leg ----
export interface OracleReading {
  feed: Hex
  priceUsdPerShare: number // multiplier-adjusted (Chainlink answer / 1e8)
  answerRaw: bigint
  updatedAt: number // unix seconds, from latestRoundData
  ageSeconds: number
  paused: boolean // token.oraclePaused() — advisory corporate-action flag
}

export interface MultiplierReading {
  raw: bigint // 1e18 = 1.0
  value: number
  pending: { newMultiplierRaw: bigint; effectiveAt: number } | null
}

export interface ChainSnapshot {
  block: number
  blockTs: number // unix seconds
  gasPriceWei: bigint
  oracle: OracleReading
  multiplier: MultiplierReading
}

export interface WalletBalances {
  eth: number
  usdg: number
  token: number // selected asset, human units (raw / 1e18)
}

export interface IChainClient {
  assertChainId(): Promise<void> // throws if RPC does not serve the configured chain id
  snapshot(): Promise<ChainSnapshot>
  balances(): Promise<WalletBalances>
}

// ---- AMM venues ----
export interface PoolQuoteSim {
  usdgIn: number
  tokenOut: number
  effPriceUsdgPerToken: number
  impactPctInclFee: number // vs spot, includes LP fee
}

export interface PoolQuote {
  venue: 'uniswap-v3' | 'uniswap-v4'
  spotUsdgPerRawToken: number // decimals-normalized (USDG 6, token 18)
  sim: PoolQuoteSim | null // quoter simulation at configured size; null if it reverted
  simError: string | null
  feePpm: number // 3000 = 0.30%
  block: number
  ts: number // unix ms, local capture time
}

export interface IVenueQuoter {
  readonly venue: 'uniswap-v3' | 'uniswap-v4'
  quote(usdgIn: number): Promise<PoolQuote>
}

// ---- App leg (Robinhood Trading MCP) ----
export type AppSession = 'regular' | 'extended-overnight' | 'closed' | 'halted' | 'unknown'

export interface AppQuote {
  status: 'disconnected' | 'connected'
  priceUsdPerShare: number | null
  ts: number | null // unix ms
  session: AppSession
  detail: string // human reason, e.g. 'MCP OAuth not provisioned (Phase 0.1 pending)'
  // Provenance (2026-07-20): distinguishes an authenticated, tradable Robinhood quote from an
  // interim reference-feed price. Nothing downstream may treat a non-executable price as a
  // real Robinhood execution quote — the app-leg surfaces stay non-executable until source is
  // 'robinhood-mcp' AND executable is true.
  source: 'robinhood-mcp' | 'reference-feed' | 'none'
  executable: boolean // true ONLY for an authenticated Robinhood quote in a tradable session
}

export interface McpToolMapping {
  // internal name -> discovered MCP tool name; populated by tools/list discovery,
  // overridable via config. NEVER hardcoded at build time.
  quote?: string
  preview_order?: string
  place_order?: string
  cancel_order?: string
  positions?: string
  buying_power?: string
  market_hours?: string
}

export interface IMcpClient {
  status(): AppQuote
  /** Connects + runs tools/list discovery. Throws with a clear reason until OAuth is provisioned. */
  connect(): Promise<void>
  mapping(): McpToolMapping | null
}

// ---- Engine (pure) ----
export interface CostInputs {
  lpFeePctTotal: number // sum of LP fees across the legs of this surface, in percent
  gasUsd: number
  impactPct: number // measured quoter impact at trade size, in percent
  notionalUsd: number // trade size the costs are measured at
}

export interface SpreadResult {
  surface: Surface
  grossPct: number | null // null when a leg is missing
  netPct: number | null
  valid: boolean
  reasons: string[] // every reason the signal is invalid / degraded; empty when clean
}

export interface ValidityInputs {
  nowS: number
  oracleUpdatedAt: number
  oraclePaused: boolean
  oracleMaxAgeS: number
  poolQuoteTsMs: number | null
  poolQuoteMaxAgeS: number
  appQuoteTsMs: number | null
  appQuoteMaxAgeS: number
  appLegRequired: boolean
  appConnected: boolean
}

export interface ValidityResult {
  valid: boolean
  reasons: string[]
}

// ---- Ledger ----
export interface LedgerLine {
  ts: number // unix ms
  block: number
  oracle: { price: number; ageS: number; paused: boolean }
  multiplier: number
  // simError preserves WHY a sim is null (revert vs RPC/transport error vs zero-output) so a
  // 72h ledger is analyzable after the fact — a null sim with no reason is not distinguishable.
  v3: { spot: number; sim: PoolQuoteSim | null; simError: string | null } | null
  v4: { spot: number; sim: PoolQuoteSim | null; simError: string | null } | null
  app: {
    status: string
    session: AppSession
    source: 'robinhood-mcp' | 'reference-feed' | 'none'
    executable: boolean
    price: number | null // app-leg price per share when available (reference or live)
  }
  gasUsd: number | null // estimated round-trip gas used in the net-spread cost (persisted, not dropped)
  surfaces: SpreadResult[]
  quote_ccy: 'USDG' // observe display treats USDG as 1 USD; marked so PnL can split later
  // Non-null on a tick that failed mid-loop: records the gap in-band so a persistent fault is
  // visible in the ledger itself, not only on stderr (continuous-run reliability).
  error?: string
}
