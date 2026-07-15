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

const assetsPath = resolve(repoRoot, 'config/assets.yaml')
const capsPath = resolve(repoRoot, 'config/cap_schedule.yaml')
const assets = parseYaml(readFileSync(assetsPath, 'utf8')) as AssetsYaml
const caps = parseYaml(readFileSync(capsPath, 'utf8')) as {
  sizing: { per_trade_notional_usd: number; drill_trade_notional_usd: number }
  signal_validity: {
    app_quote_max_age_s: number
    pool_quote_max_age_s: number
    oracle_max_age_s: number
    weekend_oracle_rule: string
  }
}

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
  // Chainlink registry — read at runtime per Robinhood docs; snapshot address is the fallback.
  chainlinkRddUrl: 'https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json',
  paths: { repoRoot, runtimeDataDir: resolve(repoRoot, 'data/runtime') },
} as const

export type Config = typeof config
