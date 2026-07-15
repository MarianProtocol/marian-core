import { createPublicClient, http, getAddress, formatUnits, parseAbi } from 'viem';

const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const client = createPublicClient({ transport: http(RPC) });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let callCount = 0;
async function paced(fn) { if (callCount++ > 0) await sleep(320); return fn(); }

const USDG = getAddress('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168');
const TOKENS = {
  AAPL: getAddress('0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9'),
  NVDA: getAddress('0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC'),
  TSLA: getAddress('0x322F0929c4625eD5bAd873c95208D54E1c003b2d'),
  SPY:  getAddress('0x117cc2133c37B721F49dE2A7a74833232B3B4C0C'),
  QQQ:  getAddress('0xD5f3879160bc7c32ebb4dC785F8a4F505888de68'),
};
const FACTORY = getAddress('0x1f7d7550b1b028f7571e69a784071f0205fd2efa');
const QUOTER  = getAddress('0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7');
const FEES = [100, 500, 3000, 10000];

const erc20Abi = parseAbi([
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function balanceOf(address) view returns (uint256)',
]);
const factoryAbi = parseAbi([
  'function getPool(address,address,uint24) view returns (address)',
]);
const poolAbi = parseAbi([
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function token0() view returns (address)',
]);
const quoterAbi = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);

const out = { meta: {}, tokens: {}, pools: {}, quotes: {} };

// --- decimals/symbols ---
out.meta.usdg = {
  decimals: await paced(() => client.readContract({ address: USDG, abi: erc20Abi, functionName: 'decimals' })),
  symbol: await paced(() => client.readContract({ address: USDG, abi: erc20Abi, functionName: 'symbol' })),
};
for (const [tk, addr] of Object.entries(TOKENS)) {
  out.tokens[tk] = {
    address: addr,
    decimals: await paced(() => client.readContract({ address: addr, abi: erc20Abi, functionName: 'decimals' })),
    symbol: await paced(() => client.readContract({ address: addr, abi: erc20Abi, functionName: 'symbol' })),
  };
}
console.error('decimals done');

// --- getPool ---
for (const [tk, addr] of Object.entries(TOKENS)) {
  out.pools[tk] = [];
  for (const fee of FEES) {
    const pool = await paced(() => client.readContract({ address: FACTORY, abi: factoryAbi, functionName: 'getPool', args: [addr, USDG, fee] }));
    if (pool !== '0x0000000000000000000000000000000000000000') {
      out.pools[tk].push({ fee, pool });
    } else {
      out.pools[tk].push({ fee, pool: null });
    }
  }
}
console.error('getPool done');

const usdgDec = Number(out.meta.usdg.decimals);

// --- pool state ---
for (const [tk, entries] of Object.entries(out.pools)) {
  const tokenAddr = TOKENS[tk];
  const tokDec = Number(out.tokens[tk].decimals);
  for (const e of entries) {
    if (!e.pool) continue;
    e.token0 = await paced(() => client.readContract({ address: e.pool, abi: poolAbi, functionName: 'token0' }));
    e.liquidity = (await paced(() => client.readContract({ address: e.pool, abi: poolAbi, functionName: 'liquidity' }))).toString();
    const slot0 = await paced(() => client.readContract({ address: e.pool, abi: poolAbi, functionName: 'slot0' }));
    e.sqrtPriceX96 = slot0[0].toString();
    e.tick = Number(slot0[1]);
    e.token_balance_raw = (await paced(() => client.readContract({ address: tokenAddr, abi: erc20Abi, functionName: 'balanceOf', args: [e.pool] }))).toString();
    e.usdg_balance_raw = (await paced(() => client.readContract({ address: USDG, abi: erc20Abi, functionName: 'balanceOf', args: [e.pool] }))).toString();

    // price math: sqrtP = sqrtPriceX96/2^96 ; rawPrice(token1 per token0) = sqrtP^2
    const sp = Number(slot0[0]) / 2 ** 96;
    const rawP = sp * sp; // token1 raw per token0 raw
    const stockIsToken0 = e.token0.toLowerCase() === tokenAddr.toLowerCase();
    e.stock_is_token0 = stockIsToken0;
    // human price of 1 stock token in USDG
    let priceUsdgPerToken;
    if (stockIsToken0) {
      // token1 = USDG: raw usdg per raw stock = rawP; human = rawP * 10^(tokDec - usdgDec)
      priceUsdgPerToken = rawP * 10 ** (tokDec - usdgDec);
    } else {
      // token0 = USDG: rawP = raw stock per raw usdg -> invert
      priceUsdgPerToken = (1 / rawP) * 10 ** (tokDec - usdgDec);
    }
    e.price_usdg_per_token = priceUsdgPerToken;
    e.token_balance = Number(formatUnits(BigInt(e.token_balance_raw), tokDec));
    e.usdg_balance = Number(formatUnits(BigInt(e.usdg_balance_raw), usdgDec));
    e.tvl_usdg_est = e.usdg_balance + e.token_balance * priceUsdgPerToken;
  }
}
console.error('pool state done');

// --- quotes via QuoterV2 (eth_call simulation of nonpayable fn works) ---
const AMOUNTS = [500n, 1000n, 5000n].map(a => a * 10n ** BigInt(usdgDec));
for (const [tk, entries] of Object.entries(out.pools)) {
  const tokenAddr = TOKENS[tk];
  const tokDec = Number(out.tokens[tk].decimals);
  out.quotes[tk] = [];
  for (const e of entries) {
    if (!e.pool) continue;
    if (BigInt(e.liquidity) === 0n) { out.quotes[tk].push({ fee: e.fee, note: 'zero liquidity, skipped' }); continue; }
    for (const amountIn of AMOUNTS) {
      try {
        const res = await paced(() => client.simulateContract({
          address: QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle',
          args: [{ tokenIn: USDG, tokenOut: tokenAddr, amountIn, fee: e.fee, sqrtPriceLimitX96: 0n }],
        }));
        const [amountOut, sqrtAfter, ticksCrossed] = res.result;
        const usdgIn = Number(formatUnits(amountIn, usdgDec));
        const tokenOut = Number(formatUnits(amountOut, tokDec));
        const expectedAtSpot = usdgIn / e.price_usdg_per_token;
        const impactPct = (1 - tokenOut / expectedAtSpot) * 100;
        out.quotes[tk].push({ fee: e.fee, usdg_in: usdgIn, token_out: tokenOut, token_out_raw: amountOut.toString(), ticks_crossed: Number(ticksCrossed), impact_pct_incl_fee: impactPct, sqrtPriceX96_after: sqrtAfter.toString() });
      } catch (err) {
        out.quotes[tk].push({ fee: e.fee, usdg_in: Number(formatUnits(amountIn, usdgDec)), error: String(err.shortMessage || err.message).slice(0, 200) });
      }
    }
  }
}
console.error('quotes done, total RPC calls:', callCount);
console.log(JSON.stringify(out, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2));
