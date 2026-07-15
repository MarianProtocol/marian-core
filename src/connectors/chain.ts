// src/connectors/chain.ts — RobinhoodChainClient: live, read-only chain leg (docs/architecture.md).
// ZERO MOCKS: every method hits the live chain. Errors surface; nothing is fabricated.
// Phase 1 invariant 6: no wallet private key, no order paths — reads only.
import { createPublicClient, defineChain, formatUnits, http, parseAbi } from 'viem'
import { config, type Config } from '../config.js'
import type {
  ChainSnapshot,
  Hex,
  IChainClient,
  MultiplierReading,
  OracleReading,
  WalletBalances,
} from '../types.js'

// Robinhood stock-token surface (uiMultiplier() selector 0xa60bf13d — verified live Phase 0).
// newUIMultiplier()/effectiveAt() may not exist before a corporate action is scheduled;
// oraclePaused() is advisory. balanceOf covers USDG (6 dec) and the stock token (18 dec).
const tokenAbi = parseAbi([
  'function uiMultiplier() view returns (uint256)',
  'function newUIMultiplier() view returns (uint256)',
  'function effectiveAt() view returns (uint256)',
  'function oraclePaused() view returns (bool)',
  'function balanceOf(address) view returns (uint256)',
])

// Chainlink AggregatorV3 proxy. answer is feed_decimals (8) fixed-point, multiplier-adjusted USD/share.
const feedAbi = parseAbi([
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
])

// ---- once-per-process warnings (advisory paths must not spam the observe loop) ----
const warnedOnce = new Set<string>()
function warnOnce(key: string, message: string): void {
  if (warnedOnce.has(key)) return
  warnedOnce.add(key)
  console.warn(`[chain] ${message}`)
}

// ---- Chainlink reference-data-directory: runtime feed resolution, cached for the process ----
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const feedCache = new Map<string, Hex>() // key: `${rddUrl}::${symbol}` -> proxyAddress

interface RddEntry {
  proxyAddress?: string
  name?: string // e.g. 'Robinhood NVDA / USD'
}

async function resolveFeedAddress(cfg: Config): Promise<Hex> {
  const key = `${cfg.chainlinkRddUrl}::${cfg.asset.symbol}`
  const cached = feedCache.get(key)
  if (cached) return cached
  const fallback = cfg.asset.oracle.chainlink_feed_snapshot
  try {
    const res = await fetch(cfg.chainlinkRddUrl, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) throw new Error(`registry HTTP ${res.status}`)
    const entries: unknown = await res.json()
    if (!Array.isArray(entries)) throw new Error('registry response is not a JSON array')
    const list = entries as RddEntry[]
    const exact = `Robinhood ${cfg.asset.symbol} / USD`
    const word = new RegExp(`\\b${cfg.asset.symbol}\\b`)
    const entry =
      list.find((e) => e.name === exact) ??
      list.find((e) => typeof e.name === 'string' && word.test(e.name))
    if (!entry || typeof entry.proxyAddress !== 'string' || !ADDRESS_RE.test(entry.proxyAddress)) {
      throw new Error(`no registry entry matching symbol ${cfg.asset.symbol}`)
    }
    const feed = entry.proxyAddress as Hex
    feedCache.set(key, feed) // success is cached for the process lifetime
    if (feed.toLowerCase() !== fallback.toLowerCase()) {
      warnOnce(
        `feed-moved:${key}`,
        `Chainlink registry feed ${feed} differs from config snapshot ${fallback}; using registry value`,
      )
    }
    return feed
  } catch (err) {
    // Fall back to the snapshot address — the subsequent latestRoundData() is still a LIVE read;
    // we never fabricate a reading. Failure is NOT cached so a recovered registry wins next poll.
    const reason = err instanceof Error ? err.message : String(err)
    warnOnce(
      `rdd-fetch-failed:${key}`,
      `Chainlink registry fetch failed (${reason}); falling back to snapshot feed ${fallback}`,
    )
    return fallback
  }
}

function makePublicClient(cfg: Config) {
  const chain = defineChain({
    id: cfg.chainId, // 4663
    name: 'Robinhood Chain',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
  })
  // batch: the logical reads of one snapshot() travel as a single batched JSON-RPC
  // HTTP request — as few round-trips as practical, polite to the keyed RPC.
  return createPublicClient({ chain, transport: http(cfg.rpcUrl, { batch: true }) })
}

export class RobinhoodChainClient implements IChainClient {
  private readonly cfg: Config
  private readonly client: ReturnType<typeof makePublicClient>

  constructor(cfg: Config = config) {
    this.cfg = cfg
    this.client = makePublicClient(cfg)
  }

  async assertChainId(): Promise<void> {
    const actual = await this.client.getChainId() // eth_chainId
    if (actual !== this.cfg.chainId) {
      throw new Error(
        `RPC chain id mismatch: eth_chainId returned ${actual}, expected ${this.cfg.chainId} (Robinhood Chain). Refusing to read.`,
      )
    }
  }

  async snapshot(): Promise<ChainSnapshot> {
    const { cfg, client } = this
    const token = cfg.asset.address
    const feed = await resolveFeedAddress(cfg)

    // One Promise.all over a batching transport -> one HTTP request for all seven reads.
    const [block, gasPriceWei, multiplierRaw, newMultiplierRaw, effectiveAtRaw, paused, round] =
      await Promise.all([
        client.getBlock({ blockTag: 'latest' }),
        client.getGasPrice(),
        client.readContract({ address: token, abi: tokenAbi, functionName: 'uiMultiplier' }),
        // Pending corporate action: tokens may not expose these before one is scheduled.
        client
          .readContract({ address: token, abi: tokenAbi, functionName: 'newUIMultiplier' })
          .catch(() => null),
        client
          .readContract({ address: token, abi: tokenAbi, functionName: 'effectiveAt' })
          .catch(() => null),
        // Advisory flag: a revert is treated as false, but recorded once so it is never silent.
        client
          .readContract({ address: token, abi: tokenAbi, functionName: 'oraclePaused' })
          .catch((err: unknown) => {
            const first = err instanceof Error ? (err.message.split('\n')[0] ?? '') : String(err)
            warnOnce(
              `oraclePaused-revert:${token}`,
              `oraclePaused() reverted on ${cfg.asset.symbol} (${token}); treating as false (advisory). ${first}`,
            )
            return false
          }),
        client.readContract({ address: feed, abi: feedAbi, functionName: 'latestRoundData' }),
      ])

    const [, answer, , updatedAt] = round
    const updatedAtS = Number(updatedAt)
    const nowS = Math.floor(Date.now() / 1000)

    const oracle: OracleReading = {
      feed,
      priceUsdPerShare: Number(answer) / 10 ** cfg.asset.oracle.feed_decimals,
      answerRaw: answer,
      updatedAt: updatedAtS,
      ageSeconds: nowS - updatedAtS,
      paused,
    }

    // Measured live 2026-07-15: NVDA's newUIMultiplier()/effectiveAt() do NOT revert when no
    // corporate action is scheduled — they return current-multiplier/0. effectiveAt === 0 therefore
    // means "nothing pending" and must map to pending=null, same as the revert case.
    const multiplier: MultiplierReading = {
      raw: multiplierRaw,
      value: Number(formatUnits(multiplierRaw, 18)), // 1e18 = 1.0
      pending:
        newMultiplierRaw !== null && effectiveAtRaw !== null && effectiveAtRaw !== 0n
          ? { newMultiplierRaw, effectiveAt: Number(effectiveAtRaw) }
          : null,
    }

    return {
      block: Number(block.number),
      blockTs: Number(block.timestamp),
      gasPriceWei,
      oracle,
      multiplier,
    }
  }

  async balances(): Promise<WalletBalances> {
    const { cfg, client } = this
    const [wei, usdgRaw, tokenRaw] = await Promise.all([
      client.getBalance({ address: cfg.walletAddress }),
      client.readContract({
        address: cfg.usdg.address,
        abi: tokenAbi,
        functionName: 'balanceOf',
        args: [cfg.walletAddress],
      }),
      client.readContract({
        address: cfg.asset.address,
        abi: tokenAbi,
        functionName: 'balanceOf',
        args: [cfg.walletAddress],
      }),
    ])
    return {
      eth: Number(formatUnits(wei, 18)),
      usdg: Number(formatUnits(usdgRaw, cfg.usdg.decimals)), // USDG is 6 decimals — verified live
      token: Number(formatUnits(tokenRaw, cfg.asset.decimals)), // stock token: 18 decimals
    }
  }
}

export function createChainClient(cfg: Config = config): IChainClient {
  return new RobinhoodChainClient(cfg)
}
