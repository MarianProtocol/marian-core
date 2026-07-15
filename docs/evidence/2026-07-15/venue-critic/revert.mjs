import { createPublicClient, http, parseAbi, keccak256, toBytes } from 'viem';
const client = createPublicClient({ transport: http('https://rpc.mainnet.chain.robinhood.com') });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// selector check
console.log('selector UnexpectedRevertBytes(bytes):', keccak256(toBytes('UnexpectedRevertBytes(bytes)')).slice(0, 10));

const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const QQQ = '0xD5f3879160bc7c32ebb4dC785F8a4F505888de68';
const AAPL = '0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9';
const V4_QUOTER = '0x8dc178efb8111bb0973dd9d722ebeff267c98f94';
const ZERO = '0x0000000000000000000000000000000000000000';
const abi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'function quoteExactInputSingle((PoolKey poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData)) returns (uint256 amountOut,uint256 gasEstimate)',
]);

// QQQ v4-10000: c0 = USDG (0x5fc5 < 0xD5f3), zeroForOne = true
// AAPL v4-500: c0 = USDG (0x5fc5 < 0xaF3D), zeroForOne = true
const cases = [
  { name: 'QQQ v4-10000', c0: USDG, c1: QQQ, fee: 10000, ts: 200 },
  { name: 'AAPL v4-500', c0: USDG, c1: AAPL, fee: 500, ts: 10 },
];
for (const c of cases) {
  await sleep(320);
  try {
    const { result } = await client.simulateContract({
      address: V4_QUOTER, abi, functionName: 'quoteExactInputSingle',
      args: [{ poolKey: { currency0: c.c0, currency1: c.c1, fee: c.fee, tickSpacing: c.ts, hooks: ZERO }, zeroForOne: true, exactAmount: 500n * 10n ** 6n, hookData: '0x' }],
    });
    console.log(c.name, '500 USDG quote SUCCEEDED:', result[0].toString());
  } catch (e) {
    const msg = (e.shortMessage || e.message) + ' || raw: ' + JSON.stringify(e.cause?.data || e.details || '').slice(0, 200);
    console.log(c.name, '500 USDG quote REVERTED:', msg.slice(0, 300));
  }
}
