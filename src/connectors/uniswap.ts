// src/connectors/uniswap.ts — UniswapVenue: live quotes only (ZERO MOCKS, read-only).
//   v3: pool.slot0() spot + QuoterV2.quoteExactInputSingle sim (eth_call)
//   v4: StateView.getSlot0(poolId) spot + v4 Quoter.quoteExactInputSingle sim (eth_call)
// Encoding/ABI details cribbed from the PROVEN live scripts in docs/evidence/2026-07-15/uni-liq/
// (measure.mjs for v3, v4check.mjs + v4quotes.mjs for v4 — all ran successfully against chain 4663).
import {
  createPublicClient,
  http,
  getAddress,
  formatUnits,
  parseAbi,
  type Address,
  type PublicClient,
} from 'viem'
import { config, type Config } from '../config.js'
import type { IVenueQuoter, PoolQuote, PoolQuoteSim } from '../types.js'

// ---------- shared helpers ----------

/**
 * sqrtPriceX96 -> human price of 1 stock token in USDG, decimals-aware.
 * Uniswap convention (v3 pools and v4 pool state alike): sqrtPriceX96 = sqrt(rawP) * 2^96
 * where rawP = raw token1 per raw token0.
 * - USDG is token0/currency0 (the live NVDA case: 0x5fc5... < 0xd060...): rawP = raw token
 *   per raw USDG, so invert -> USDG/token, then scale by 10^(tokenDec - usdgDec).
 * - USDG is token1/currency1: rawP is already raw USDG per raw token, same decimal scaling.
 * Orientation verified live: v3 NVDA/USDG slot0 -> ~2xx USDG/NVDA (docs/evidence/2026-07-15/uni-liq/).
 */
export function sqrtPriceX96ToUsdgPerToken(
  sqrtPriceX96: bigint,
  usdgIsToken0: boolean,
  usdgDecimals: number,
  tokenDecimals: number,
): number {
  const sp = Number(sqrtPriceX96) / 2 ** 96
  const rawP = sp * sp // raw token1 per raw token0
  const scale = 10 ** (tokenDecimals - usdgDecimals)
  return usdgIsToken0 ? (1 / rawP) * scale : rawP * scale
}

function errText(e: unknown): string {
  if (e && typeof e === 'object') {
    const short = (e as { shortMessage?: unknown }).shortMessage
    if (typeof short === 'string' && short.length > 0) return short.slice(0, 300)
    if (e instanceof Error) return e.message.slice(0, 300)
  }
  return String(e).slice(0, 300)
}

function usdgToRaw(usdgIn: number, usdgDecimals: number): bigint {
  // human -> raw, rounded (quoter takes integer raw units)
  return BigInt(Math.round(usdgIn * 10 ** usdgDecimals))
}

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
      // Buy leg (USDG in): eff > spot -> positive impact (cost), sign correct by construction.
      impactPctInclFee: (effPriceUsdgPerToken / spot - 1) * 100,
    },
    simError: null,
  }
}

function venueAddress(cfg: Config, key: string): Address {
  const raw = cfg.uniswap[key]
  if (!raw) throw new Error(`assets.yaml venues.uniswap.${key} is missing`)
  return getAddress(raw)
}

function makeClient(cfg: Config): PublicClient {
  return createPublicClient({ transport: http(cfg.rpcUrl) })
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

class UniswapV3Quoter implements IVenueQuoter {
  readonly venue = 'uniswap-v3' as const
  private readonly client: PublicClient
  private readonly pool: Address
  private readonly quoter: Address
  private readonly usdgAddr: Address
  private readonly tokenAddr: Address
  private readonly usdgIsToken0: boolean
  private readonly feePpm: number
  private readonly usdgDec: number
  private readonly tokenDec: number

  constructor(cfg: Config) {
    this.client = makeClient(cfg)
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

  async quote(usdgIn: number): Promise<PoolQuote> {
    // Sequential, polite: block -> slot0 -> quoter sim. One block fetch per quote.
    const block = Number(await this.client.getBlockNumber())
    const slot0 = await this.client.readContract({
      address: this.pool,
      abi: v3PoolAbi,
      functionName: 'slot0',
    })
    const spot = sqrtPriceX96ToUsdgPerToken(slot0[0], this.usdgIsToken0, this.usdgDec, this.tokenDec)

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
      // Thin pools legitimately revert — that is data, not failure.
      simError = errText(e)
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

class UniswapV4Quoter implements IVenueQuoter {
  readonly venue = 'uniswap-v4' as const
  private readonly client: PublicClient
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
    this.client = makeClient(cfg)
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

  async quote(usdgIn: number): Promise<PoolQuote> {
    // Sequential, polite: block -> StateView.getSlot0 -> v4 quoter sim. One block fetch per quote.
    const block = Number(await this.client.getBlockNumber())
    const slot0 = await this.client.readContract({
      address: this.stateView,
      abi: v4StateViewAbi,
      functionName: 'getSlot0',
      args: [this.poolId],
    })
    const spot = sqrtPriceX96ToUsdgPerToken(
      slot0[0],
      this.usdgIsCurrency0,
      this.usdgDec,
      this.tokenDec,
    )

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
            poolKey: {
              currency0: this.currency0,
              currency1: this.currency1,
              fee: this.feePpm,
              tickSpacing: this.tickSpacing,
              hooks: this.hooks,
            },
            zeroForOne: this.usdgIsCurrency0,
            exactAmount: usdgToRaw(usdgIn, this.usdgDec),
            hookData: '0x',
          },
        ],
      })
      ;({ sim, simError } = buildSim(usdgIn, res.result[0], this.tokenDec, spot))
    } catch (e) {
      // Thin pools legitimately revert — that is data, not failure.
      simError = errText(e)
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

export function createV3Quoter(cfg: Config = config): IVenueQuoter {
  return new UniswapV3Quoter(cfg)
}

export function createV4Quoter(cfg: Config = config): IVenueQuoter {
  return new UniswapV4Quoter(cfg)
}
