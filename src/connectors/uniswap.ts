// src/connectors/uniswap.ts — UniswapVenue: live quotes only (ZERO MOCKS, read-only).
//   v3: pool.slot0() spot + QuoterV2.quoteExactInputSingle sim (eth_call)
//   v4: StateView.getSlot0(poolId) spot + v4 Quoter.quoteExactInputSingle sim (eth_call)
// Encoding/ABI details cribbed from the PROVEN live scripts in docs/evidence/2026-07-15/uni-liq/
// (measure.mjs for v3, v4check.mjs + v4quotes.mjs for v4 — all ran successfully against chain 4663).
import {
  getAddress,
  formatUnits,
  parseAbi,
  BaseError,
  HttpRequestError,
  TimeoutError,
  ExecutionRevertedError,
  ContractFunctionRevertedError,
  type Address,
} from 'viem'
import { config, type Config } from '../config.js'
import {
  poolSpotUsdgPerToken,
  buyImpactPctInclFee,
  sellImpactPctInclFee,
} from '../engine/spread.js'
import { makePublicClient, type MarianPublicClient } from './rpc.js'
import type { IVenueQuoter, PoolQuote, PoolQuoteSim } from '../types.js'

// ---------- extended quoter interface (sell direction; frozen IVenueQuoter is buy-only) ----------

/**
 * The concrete Uniswap quoters expose a SELL sim (token -> USDG) in addition to the frozen
 * IVenueQuoter buy `quote(usdgIn)`. types.ts is frozen, so the sell method lives on this local
 * super-interface; it still IS-A IVenueQuoter, so existing consumers (observe.ts, live-read.test)
 * that type against IVenueQuoter are unaffected. Review finding #2: the sell leg must be costed
 * with a real token->USDG sim, not a second buy-side sim.
 */
export interface IUniswapQuoter extends IVenueQuoter {
  /**
   * SELL sim: simulate selling `tokenInQty` tokens back into the pool for USDG.
   * AMOUNT CONVENTION: pass the token quantity the BUY leg would yield (buy `quote(usdgIn)` ->
   * PoolQuoteSim.tokenOut), so the pair models one round trip at the drill notional.
   *
   * The returned PoolQuote reuses the (frozen, buy-named) PoolQuoteSim shape with sell semantics:
   *  - effPriceUsdgPerToken = USDG received / tokens sold (unambiguous; below spot on a normal sell)
   *  - impactPctInclFee     = sell-side, fee-INCLUSIVE, positive = cost (same sign as the buy leg)
   *  - usdgIn  = USDG received from the sell (the USDG leg magnitude — an OUTPUT on a sell)
   *  - tokenOut = tokens sold into the pool (the token leg magnitude — the INPUT on a sell)
   * i.e. the usdg and token fields keep their currency, but on a sell the in/out roles invert.
   */
  quoteSell(tokenInQty: number): Promise<PoolQuote>
}

// ---------- shared helpers ----------

function errText(e: unknown): string {
  if (e && typeof e === 'object') {
    const short = (e as { shortMessage?: unknown }).shortMessage
    if (typeof short === 'string' && short.length > 0) return short.slice(0, 300)
    if (e instanceof Error) return e.message.slice(0, 300)
  }
  return String(e).slice(0, 300)
}

const TRANSPORT_HINT_RE = /timeout|timed out|network|fetch failed|econnrefused|enotfound|getaddrinfo|socket|dns|connect/i

/**
 * Review finding #4: the quoter try/catch conflated a contract REVERT (thin pool, custom error,
 * require — the node answered and the call reverted; this is *data*) with a TRANSPORT/RPC error
 * (unreachable node, timeout, HTTP failure — the read never happened; this is an *outage*). Both
 * became an opaque simError string, so a 72h ledger couldn't tell "no liquidity here" from "the
 * RPC was down". Classify and prefix so downstream analysis can split them:
 *   'revert: ...'    — the pool/quoter reverted (real market condition)
 *   'rpc-error: ...' — a transport/RPC-layer failure (infrastructure)
 */
export function classifySimError(e: unknown): string {
  const detail = errText(e)
  if (e instanceof BaseError) {
    // Transport first: an HTTP/timeout failure never carries a valid revert, so it wins. (A call
    // that reaches the node and reverts returns HTTP 200 — no HttpRequestError in its cause chain.)
    const transport = e.walk((err) => err instanceof HttpRequestError || err instanceof TimeoutError)
    if (transport) return `rpc-error: ${detail}`
    const revert = e.walk(
      (err) => err instanceof ContractFunctionRevertedError || err instanceof ExecutionRevertedError,
    )
    if (revert || /revert/i.test(detail)) return `revert: ${detail}`
    // A BaseError that is neither a decoded revert nor a clear transport failure: if the message
    // smells like transport, say so; otherwise default to revert (contract-execution errors
    // dominate this branch — e.g. an undecodable custom error still means the call reached+failed).
    return TRANSPORT_HINT_RE.test(detail) ? `rpc-error: ${detail}` : `revert: ${detail}`
  }
  // Non-viem throw (our own guard, a TypeError, a raw fetch failure): infer from the message.
  return /revert/i.test(detail) ? `revert: ${detail}` : `rpc-error: ${detail}`
}

function usdgToRaw(usdgIn: number, usdgDecimals: number): bigint {
  // human -> raw, rounded (quoter takes integer raw units)
  return BigInt(Math.round(usdgIn * 10 ** usdgDecimals))
}

function tokenToRaw(tokenQty: number, tokenDecimals: number): bigint {
  // human -> raw, rounded (quoter takes integer raw units). 18-dec tokens: guard tiny quantities
  // from rounding to 0 by using a string-free integer round.
  return BigInt(Math.round(tokenQty * 10 ** tokenDecimals))
}

/** BUY sim (USDG in -> token out) -> PoolQuoteSim, using the tested engine impact fn. */
function buildSim(
  usdgIn: number,
  amountOutRaw: bigint,
  tokenDecimals: number,
  spot: number,
): { sim: PoolQuoteSim | null; simError: string | null } {
  if (amountOutRaw === 0n) {
    // Zero out at nonzero in is not a price — report it as sim failure data, never Infinity.
    return { sim: null, simError: 'quoter returned amountOut=0' }
  }
  const tokenOut = Number(formatUnits(amountOutRaw, tokenDecimals))
  const effPriceUsdgPerToken = usdgIn / tokenOut
  return {
    sim: {
      usdgIn,
      tokenOut,
      effPriceUsdgPerToken,
      impactPctInclFee: buyImpactPctInclFee(effPriceUsdgPerToken, spot),
    },
    simError: null,
  }
}

/**
 * SELL sim (token in -> USDG out) -> PoolQuoteSim (buy-named fields carry sell semantics; see
 * IUniswapQuoter.quoteSell). Review finding #2.
 */
function buildSellSim(
  tokenInQty: number,
  amountOutRaw: bigint,
  usdgDecimals: number,
  spot: number,
): { sim: PoolQuoteSim | null; simError: string | null } {
  if (!Number.isFinite(tokenInQty) || tokenInQty <= 0) {
    return { sim: null, simError: `sell input not positive (tokenInQty=${tokenInQty})` }
  }
  if (amountOutRaw === 0n) {
    return { sim: null, simError: 'quoter returned amountOut=0' }
  }
  const usdgOut = Number(formatUnits(amountOutRaw, usdgDecimals))
  const effPriceUsdgPerToken = usdgOut / tokenInQty
  return {
    sim: {
      usdgIn: usdgOut, // USDG RECEIVED (output side on a sell) — see quoteSell field convention
      tokenOut: tokenInQty, // tokens SOLD (input side on a sell)
      effPriceUsdgPerToken,
      impactPctInclFee: sellImpactPctInclFee(effPriceUsdgPerToken, spot),
    },
    simError: null,
  }
}

function venueAddress(cfg: Config, key: string): Address {
  const raw = cfg.uniswap[key]
  if (!raw) throw new Error(`assets.yaml venues.uniswap.${key} is missing`)
  return getAddress(raw)
}

// ---------- ABIs (verbatim from the proven evidence scripts) ----------

const v3PoolAbi = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
])

const v3QuoterV2Abi = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
])

const v4StateViewAbi = parseAbi([
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
])

// v4 Quoter ABI exactly as in docs/evidence/2026-07-15/uni-liq/v4quotes.mjs (ran successfully live).
const v4QuoterAbi = [
  {
    type: 'function',
    name: 'quoteExactInputSingle',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          {
            name: 'poolKey',
            type: 'tuple',
            components: [
              { name: 'currency0', type: 'address' },
              { name: 'currency1', type: 'address' },
              { name: 'fee', type: 'uint24' },
              { name: 'tickSpacing', type: 'int24' },
              { name: 'hooks', type: 'address' },
            ],
          },
          { name: 'zeroForOne', type: 'bool' },
          { name: 'exactAmount', type: 'uint128' },
          { name: 'hookData', type: 'bytes' },
        ],
      },
    ],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'gasEstimate', type: 'uint256' },
    ],
  },
] as const

// ---------- v3 ----------

class UniswapV3Quoter implements IUniswapQuoter {
  readonly venue = 'uniswap-v3' as const
  private readonly client: MarianPublicClient
  private readonly pool: Address
  private readonly quoter: Address
  private readonly usdgAddr: Address
  private readonly tokenAddr: Address
  private readonly usdgIsToken0: boolean
  private readonly feePpm: number
  private readonly usdgDec: number
  private readonly tokenDec: number

  constructor(cfg: Config) {
    this.client = makePublicClient(cfg) // shared factory (rpc.ts): chain 4663 + batched transport
    this.pool = getAddress(cfg.asset.pools.uniswap_v3.pool)
    this.quoter = venueAddress(cfg, 'v3_quoter_v2')
    this.usdgAddr = getAddress(cfg.usdg.address)
    this.tokenAddr = getAddress(cfg.asset.address)
    // Verified live 2026-07-15: NVDA/USDG v3 pool token0 = USDG (0x5fc5... < 0xd060...).
    // Computed from addresses (v3 factory orders token0 < token1) instead of hardcoding.
    this.usdgIsToken0 = this.usdgAddr.toLowerCase() < this.tokenAddr.toLowerCase()
    this.feePpm = cfg.asset.pools.uniswap_v3.fee
    this.usdgDec = cfg.usdg.decimals
    this.tokenDec = cfg.asset.decimals
  }

  /** block + spot via the consolidated engine fn (finding #7). Kept OUTSIDE the sim try/catch. */
  private async readBlockAndSpot(): Promise<{ block: number; spot: number }> {
    const block = Number(await this.client.getBlockNumber())
    const slot0 = await this.client.readContract({
      address: this.pool,
      abi: v3PoolAbi,
      functionName: 'slot0',
    })
    // poolSpotUsdgPerToken is the tested engine copy (src/engine/spread.ts) — the private
    // sqrtPrice helper this file used to carry was deleted (finding #7). NVDA pool is 6/18.
    const spot = poolSpotUsdgPerToken(slot0[0], this.usdgIsToken0)
    return { block, spot }
  }

  async quote(usdgIn: number): Promise<PoolQuote> {
    // Sequential, polite: block -> slot0 -> quoter sim. One block fetch per quote.
    const { block, spot } = await this.readBlockAndSpot()

    let sim: PoolQuoteSim | null = null
    let simError: string | null = null
    try {
      // QuoterV2.quoteExactInputSingle is nonpayable -> simulateContract = eth_call simulation.
      const res = await this.client.simulateContract({
        address: this.quoter,
        abi: v3QuoterV2Abi,
        functionName: 'quoteExactInputSingle',
        args: [
          {
            tokenIn: this.usdgAddr,
            tokenOut: this.tokenAddr,
            amountIn: usdgToRaw(usdgIn, this.usdgDec),
            fee: this.feePpm,
            sqrtPriceLimitX96: 0n,
          },
        ],
      })
      ;({ sim, simError } = buildSim(usdgIn, res.result[0], this.tokenDec, spot))
    } catch (e) {
      // Thin pools legitimately revert (data) vs an RPC outage — classify, don't conflate (#4).
      simError = classifySimError(e)
    }

    return {
      venue: this.venue,
      spotUsdgPerRawToken: spot,
      sim,
      simError,
      feePpm: this.feePpm,
      block,
      ts: Date.now(),
    }
  }

  async quoteSell(tokenInQty: number): Promise<PoolQuote> {
    // SELL leg: token -> USDG. Same QuoterV2 fn, tokenIn/tokenOut swapped (finding #2).
    const { block, spot } = await this.readBlockAndSpot()

    let sim: PoolQuoteSim | null = null
    let simError: string | null = null
    try {
      const res = await this.client.simulateContract({
        address: this.quoter,
        abi: v3QuoterV2Abi,
        functionName: 'quoteExactInputSingle',
        args: [
          {
            tokenIn: this.tokenAddr,
            tokenOut: this.usdgAddr,
            amountIn: tokenToRaw(tokenInQty, this.tokenDec),
            fee: this.feePpm,
            sqrtPriceLimitX96: 0n,
          },
        ],
      })
      ;({ sim, simError } = buildSellSim(tokenInQty, res.result[0], this.usdgDec, spot))
    } catch (e) {
      simError = classifySimError(e)
    }

    return {
      venue: this.venue,
      spotUsdgPerRawToken: spot,
      sim,
      simError,
      feePpm: this.feePpm,
      block,
      ts: Date.now(),
    }
  }
}

// ---------- v4 ----------

class UniswapV4Quoter implements IUniswapQuoter {
  readonly venue = 'uniswap-v4' as const
  private readonly client: MarianPublicClient
  private readonly stateView: Address
  private readonly quoter: Address
  private readonly poolId: `0x${string}`
  private readonly currency0: Address
  private readonly currency1: Address
  private readonly usdgIsCurrency0: boolean
  private readonly feePpm: number
  private readonly tickSpacing: number
  private readonly hooks: Address
  private readonly usdgDec: number
  private readonly tokenDec: number

  constructor(cfg: Config) {
    this.client = makePublicClient(cfg) // shared factory (rpc.ts): chain 4663 + batched transport
    this.stateView = venueAddress(cfg, 'v4_state_view')
    this.quoter = venueAddress(cfg, 'v4_quoter')
    const p = cfg.asset.pools.uniswap_v4
    this.poolId = p.pool_id
    const usdgAddr = getAddress(cfg.usdg.address)
    const tokenAddr = getAddress(cfg.asset.address)
    // v4 currency ordering: currency0 < currency1. Live pool: currency0 = USDG (0x5fc5... < 0xd060...).
    this.usdgIsCurrency0 = usdgAddr.toLowerCase() < tokenAddr.toLowerCase()
    ;[this.currency0, this.currency1] = this.usdgIsCurrency0
      ? [usdgAddr, tokenAddr]
      : [tokenAddr, usdgAddr]
    this.feePpm = p.fee
    this.tickSpacing = p.tick_spacing
    this.hooks = getAddress(p.hooks)
    this.usdgDec = cfg.usdg.decimals
    this.tokenDec = cfg.asset.decimals
  }

  private get poolKey() {
    return {
      currency0: this.currency0,
      currency1: this.currency1,
      fee: this.feePpm,
      tickSpacing: this.tickSpacing,
      hooks: this.hooks,
    }
  }

  /** block + spot via the consolidated engine fn (finding #7). Kept OUTSIDE the sim try/catch. */
  private async readBlockAndSpot(): Promise<{ block: number; spot: number }> {
    const block = Number(await this.client.getBlockNumber())
    const slot0 = await this.client.readContract({
      address: this.stateView,
      abi: v4StateViewAbi,
      functionName: 'getSlot0',
      args: [this.poolId],
    })
    // poolSpotUsdgPerToken is the tested engine copy (finding #7). NVDA v4 pool is 6/18.
    const spot = poolSpotUsdgPerToken(slot0[0], this.usdgIsCurrency0)
    return { block, spot }
  }

  async quote(usdgIn: number): Promise<PoolQuote> {
    // Sequential, polite: block -> StateView.getSlot0 -> v4 quoter sim. One block fetch per quote.
    const { block, spot } = await this.readBlockAndSpot()

    let sim: PoolQuoteSim | null = null
    let simError: string | null = null
    try {
      // v4 Quoter.quoteExactInputSingle is nonpayable -> simulateContract = eth_call simulation.
      // zeroForOne = USDG->token given the live ordering (USDG = currency0).
      const res = await this.client.simulateContract({
        address: this.quoter,
        abi: v4QuoterAbi,
        functionName: 'quoteExactInputSingle',
        args: [
          {
            poolKey: this.poolKey,
            zeroForOne: this.usdgIsCurrency0,
            exactAmount: usdgToRaw(usdgIn, this.usdgDec),
            hookData: '0x',
          },
        ],
      })
      ;({ sim, simError } = buildSim(usdgIn, res.result[0], this.tokenDec, spot))
    } catch (e) {
      // Thin pools legitimately revert (data) vs an RPC outage — classify, don't conflate (#4).
      simError = classifySimError(e)
    }

    return {
      venue: this.venue,
      spotUsdgPerRawToken: spot,
      sim,
      simError,
      feePpm: this.feePpm,
      block,
      ts: Date.now(),
    }
  }

  async quoteSell(tokenInQty: number): Promise<PoolQuote> {
    // SELL leg: token -> USDG. Same v4 Quoter fn; zeroForOne flips to !usdgIsCurrency0 (#2).
    const { block, spot } = await this.readBlockAndSpot()

    let sim: PoolQuoteSim | null = null
    let simError: string | null = null
    try {
      const res = await this.client.simulateContract({
        address: this.quoter,
        abi: v4QuoterAbi,
        functionName: 'quoteExactInputSingle',
        args: [
          {
            poolKey: this.poolKey,
            zeroForOne: !this.usdgIsCurrency0,
            exactAmount: tokenToRaw(tokenInQty, this.tokenDec),
            hookData: '0x',
          },
        ],
      })
      ;({ sim, simError } = buildSellSim(tokenInQty, res.result[0], this.usdgDec, spot))
    } catch (e) {
      simError = classifySimError(e)
    }

    return {
      venue: this.venue,
      spotUsdgPerRawToken: spot,
      sim,
      simError,
      feePpm: this.feePpm,
      block,
      ts: Date.now(),
    }
  }
}

// ---------- factories ----------

export function createV3Quoter(cfg: Config = config): IUniswapQuoter {
  return new UniswapV3Quoter(cfg)
}

export function createV4Quoter(cfg: Config = config): IUniswapQuoter {
  return new UniswapV4Quoter(cfg)
}
