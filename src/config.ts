// Supervisor-owned. Loads env + YAML configs. PHASE 1 RULE: the wallet PRIVATE KEY is
// deliberately never read here — order paths do not exist yet (docs/architecture.md invariant 6).
import { readFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import type { Hex } from './types.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!existsSync(path)) return out
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const eq = t.indexOf('=')
    if (eq <= 0) continue
    out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim()
  }
  return out
}

// Precedence: process.env > env file. File location: $MARIAN_ENV_FILE, else ../.env next to the repo.
const envFile = parseEnvFile(process.env.MARIAN_ENV_FILE ?? resolve(repoRoot, '../.env'))
function env(key: string): string | undefined {
  return process.env[key] ?? envFile[key]
}

function req(key: string): string {
  const v = env(key)
  if (!v) throw new Error(`Missing required env: ${key} (set it in the env file or process env)`)
  return v
}

interface AssetsYaml {
  meta: { chain_id: number; rpc_public: string }
  quote_asset: { symbol: string; address: Hex; decimals: number }
  selected: {
    symbol: string
    address: Hex
    decimals: number
    oracle: { chainlink_feed_snapshot: Hex; feed_decimals: number }
    pools: {
      uniswap_v4: { pool_id: Hex; fee: number; tick_spacing: number; hooks: Hex }
      uniswap_v3: { pool: Hex; fee: number }
    }
  }
  venues: { uniswap: Record<string, Hex> }
}

// Full cap_schedule.yaml shape (human-owned risk limits; agents ENCODE these, never alter them).
interface CapSchedule {
  meta: { version: number; owner: string; owner_contact: string; signed_date: string; reference_inventory_usd: number }
  sizing: {
    per_trade_notional_usd: number
    drill_trade_notional_usd: number
    per_day_notional_usd: number
    per_day_trade_count: number
    app_leg_day_trades_per_5d: number
  }
  drawdown: { max_daily_drawdown_pct: number; max_total_drawdown_pct: number; never_raise_caps_in_drawdown: boolean }
  execution: {
    max_slippage_pct: number
    slippage_hard_ceiling_pct: number
    gas_budget_per_trade_usd: number
    gas_budget_per_day_usd: number
    skip_if_costs_exceed_gross_spread_pct: number
  }
  inventory: { target_split: string; rebalance_trigger_drift_pct: number; hard_block_drift_pct: number }
  position: { max_position_age_hours: number; unwind_style: string }
  signal_validity: {
    app_quote_max_age_s: number
    pool_quote_max_age_s: number
    oracle_max_age_s: number
    weekend_oracle_rule: string
  }
  kill_switch: { authority: string[]; auto_freeze_on_session_loss: boolean; re_arm_requires: string[] }
  escalation: {
    clean_round_trips_required: number
    incident_free_days_required: number
    max_step_multiplier: number
    requires: string[]
  }
}

const assetsPath = resolve(repoRoot, 'config/assets.yaml')
const capsPath = resolve(repoRoot, 'config/cap_schedule.yaml')
const assets = parseYaml(readFileSync(assetsPath, 'utf8')) as AssetsYaml
const caps = parseYaml(readFileSync(capsPath, 'utf8')) as CapSchedule

// App-leg mode: 'reference' (interim — real public equity data, ORDERS DISABLED, non-executable)
// until the Robinhood account clears review and OAuth is provisioned; then 'live'.
const appLegMode = (env('MARIAN_APP_LEG_MODE') ?? 'reference') as 'reference' | 'live'

export const config = {
  chainId: assets.meta.chain_id,
  rpcUrl: req('RH_RPC_URL'),
  rpcUrlPublic: env('RH_RPC_URL_PUBLIC') ?? assets.meta.rpc_public,
  walletAddress: req('RH_CHAIN_WALLET_ADDRESS') as Hex,
  mcpUrl: env('ROBINHOOD_MCP_URL') ?? 'https://agent.robinhood.com/mcp/trading',
  usdg: assets.quote_asset,
  asset: assets.selected,
  uniswap: assets.venues.uniswap,
  caps,
  appLegMode,
  // Interim app-leg reference source (real, keyless public equity data). Yahoo v8 chart:
  // `${baseUrl}/${symbol}` → .chart.result[0].meta.regularMarketPrice / regularMarketTime.
  // Overridable so a second real provider can be swapped in; never a fixture.
  referenceEquity: {
    provider: env('MARIAN_REF_EQUITY_PROVIDER') ?? 'yahoo-v8',
    baseUrl: env('MARIAN_REF_EQUITY_URL') ?? 'https://query1.finance.yahoo.com/v8/finance/chart',
    symbol: assets.selected.symbol,
  },
  // Chainlink registry — read at runtime per Robinhood docs; snapshot address is the fallback.
  chainlinkRddUrl: 'https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json',
  paths: { repoRoot, runtimeDataDir: resolve(repoRoot, 'data/runtime') },
} as const

export type Config = typeof config
