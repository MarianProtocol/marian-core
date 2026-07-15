import { createPublicClient, http, getAddress, parseAbi, encodeAbiParameters, keccak256 } from 'viem';

const client = createPublicClient({ transport: http('https://rpc.mainnet.chain.robinhood.com') });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const STATEVIEW = getAddress('0xf3334192d15450cdd385c8b70e03f9a6bd9e673b');
const POOLMANAGER = getAddress('0x8366a39cc670b4001a1121b8f6a443a643e40951');
const USDG = getAddress('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168');
const TOKENS = {
  AAPL: getAddress('0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9'),
  NVDA: getAddress('0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC'),
  TSLA: getAddress('0x322F0929c4625eD5bAd873c95208D54E1c003b2d'),
  SPY:  getAddress('0x117cc2133c37B721F49dE2A7a74833232B3B4C0C'),
  QQQ:  getAddress('0xD5f3879160bc7c32ebb4dC785F8a4F505888de68'),
};
const TIERS = [[100,1],[500,10],[3000,60],[10000,200]];
const ZERO = '0x0000000000000000000000000000000000000000';

const svAbi = parseAbi([
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32 poolId) view returns (uint128)',
]);

// sanity: code exists at StateView + PoolManager
for (const a of [STATEVIEW, POOLMANAGER]) {
  const code = await client.getCode({ address: a });
  console.error(a, 'code bytes:', code ? (code.length - 2) / 2 : 0);
  await sleep(320);
}

const results = [];
for (const [tk, addr] of Object.entries(TOKENS)) {
  const [c0, c1] = addr.toLowerCase() < USDG.toLowerCase() ? [addr, USDG] : [USDG, addr];
  for (const [fee, spacing] of TIERS) {
    const poolId = keccak256(encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
      [c0, c1, fee, spacing, ZERO]
    ));
    try {
      const s = await client.readContract({ address: STATEVIEW, abi: svAbi, functionName: 'getSlot0', args: [poolId] });
      await sleep(320);
      if (s[0] !== 0n) {
        const liq = await client.readContract({ address: STATEVIEW, abi: svAbi, functionName: 'getLiquidity', args: [poolId] });
        await sleep(320);
        results.push({ ticker: tk, fee, spacing, poolId, sqrtPriceX96: s[0].toString(), liquidity: liq.toString() });
      }
    } catch (e) {
      results.push({ ticker: tk, fee, error: String(e.shortMessage || e.message).slice(0, 120) });
      await sleep(320);
    }
  }
}
console.log(JSON.stringify({ initialized_v4_pools: results }, null, 2));
