import { createPublicClient, http, getAddress, formatUnits } from 'viem';

const client = createPublicClient({ transport: http('https://rpc.mainnet.chain.robinhood.com') });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const V4QUOTER = getAddress('0x8dc178efb8111bb0973dd9d722ebeff267c98f94');
const USDG = getAddress('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168');
const TOKENS = {
  AAPL: getAddress('0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9'),
  NVDA: getAddress('0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC'),
  TSLA: getAddress('0x322F0929c4625eD5bAd873c95208D54E1c003b2d'),
  SPY:  getAddress('0x117cc2133c37B721F49dE2A7a74833232B3B4C0C'),
  QQQ:  getAddress('0xD5f3879160bc7c32ebb4dC785F8a4F505888de68'),
};
const ZERO = '0x0000000000000000000000000000000000000000';

// initialized pools found by v4check.mjs: [ticker, fee, spacing, sqrtPriceX96]
const POOLS = [
  ['AAPL', 500, 10, '4443747734922354631029876969179702'],
  ['AAPL', 3000, 60, '4448542657940402766385094549480767'],
  ['AAPL', 10000, 200, '4455240180016301231591791958629677'],
  ['NVDA', 3000, 60, '5441664598222367568801417052415322'],
  ['NVDA', 10000, 200, '5423124609779812907177532315027561'],
  ['TSLA', 3000, 60, '1579313029510625597769836'],
  ['TSLA', 10000, 200, '1577805480689250806846249'],
  ['SPY', 3000, 60, '2178212383018408846049226'],
  ['SPY', 10000, 200, '2189483574220750640940720'],
  ['QQQ', 10000, 200, '2965412088747209799297176055213710'],
];

const quoterAbi = [{
  type: 'function', name: 'quoteExactInputSingle', stateMutability: 'nonpayable',
  inputs: [{ name: 'params', type: 'tuple', components: [
    { name: 'poolKey', type: 'tuple', components: [
      { name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' },
      { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' },
    ]},
    { name: 'zeroForOne', type: 'bool' },
    { name: 'exactAmount', type: 'uint128' },
    { name: 'hookData', type: 'bytes' },
  ]}],
  outputs: [{ name: 'amountOut', type: 'uint256' }, { name: 'gasEstimate', type: 'uint256' }],
}];

const AMOUNTS = [500n * 10n ** 6n, 1000n * 10n ** 6n, 5000n * 10n ** 6n];
const out = [];
for (const [tk, fee, spacing, sqrtStr] of POOLS) {
  const token = TOKENS[tk];
  const usdgIs0 = USDG.toLowerCase() < token.toLowerCase();
  const [c0, c1] = usdgIs0 ? [USDG, token] : [token, USDG];
  // spot price: USDG per 1 token (human)
  const sp = Number(sqrtStr) / 2 ** 96;
  const rawP = sp * sp; // token1 raw per token0 raw
  const priceUsdgPerToken = usdgIs0 ? (1 / rawP) * 1e12 : rawP * 1e12; // 10^(18-6)
  for (const amountIn of AMOUNTS) {
    try {
      const res = await client.simulateContract({
        address: V4QUOTER, abi: quoterAbi, functionName: 'quoteExactInputSingle',
        args: [{ poolKey: { currency0: c0, currency1: c1, fee, tickSpacing: spacing, hooks: ZERO }, zeroForOne: usdgIs0, exactAmount: amountIn, hookData: '0x' }],
      });
      const [amountOut] = res.result;
      const usdgIn = Number(formatUnits(amountIn, 6));
      const tokenOut = Number(formatUnits(amountOut, 18));
      const expectedAtSpot = usdgIn / priceUsdgPerToken;
      out.push({ ticker: tk, fee, usdg_in: usdgIn, token_out: tokenOut, token_out_raw: amountOut.toString(), spot_usdg_per_token: priceUsdgPerToken, impact_pct_incl_fee: (1 - tokenOut / expectedAtSpot) * 100 });
    } catch (e) {
      out.push({ ticker: tk, fee, usdg_in: Number(formatUnits(amountIn, 6)), error: String(e.shortMessage || e.message).slice(0, 150) });
    }
    await sleep(320);
  }
}
console.log(JSON.stringify(out, null, 2));
