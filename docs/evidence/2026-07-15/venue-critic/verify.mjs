import { createPublicClient, http, parseAbi, encodeAbiParameters, keccak256, formatUnits } from 'viem';

const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const client = createPublicClient({ transport: http(RPC) });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const PAUSE = 320;

const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const TOKENS = {
  AAPL: '0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9',
  NVDA: '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC',
  TSLA: '0x322F0929c4625eD5bAd873c95208D54E1c003b2d',
  SPY:  '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C',
  QQQ:  '0xD5f3879160bc7c32ebb4dC785F8a4F505888de68',
};

const V3_FACTORY = '0x1f7d7550b1b028f7571e69a784071f0205fd2efa';
const V3_QUOTER = '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7';
const V4_POOL_MANAGER = '0x8366a39cc670b4001a1121b8f6a443a643e40951';
const V4_STATE_VIEW = '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b';
const V4_QUOTER = '0x8dc178efb8111bb0973dd9d722ebeff267c98f94';

const erc20Abi = parseAbi([
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function balanceOf(address) view returns (uint256)',
]);
const factoryAbi = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const poolAbi = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)',
  'function liquidity() view returns (uint128)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
]);
const quoterV2Abi = parseAbi([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
]);
const stateViewAbi = parseAbi([
  'function getSlot0(bytes32) view returns (uint160 sqrtPriceX96,int24 tick,uint24 protocolFee,uint24 lpFee)',
  'function getLiquidity(bytes32) view returns (uint128)',
]);
const v4QuoterAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'function quoteExactInputSingle((PoolKey poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData)) returns (uint256 amountOut,uint256 gasEstimate)',
]);

async function rc(args) { await sleep(PAUSE); return client.readContract(args); }

// ---- 1. code sizes ----
console.log('== CODE SIZES ==');
for (const [name, addr] of Object.entries({ V3_FACTORY, V3_QUOTER, V4_POOL_MANAGER, V4_STATE_VIEW, V4_QUOTER })) {
  await sleep(PAUSE);
  const code = await client.getCode({ address: addr });
  console.log(name, addr, 'codeBytes:', code ? (code.length - 2) / 2 : 0);
}

// ---- 2. token metadata ----
console.log('== TOKEN METADATA ==');
for (const [tk, addr] of Object.entries({ USDG, ...TOKENS })) {
  const dec = await rc({ address: addr, abi: erc20Abi, functionName: 'decimals' });
  const sym = await rc({ address: addr, abi: erc20Abi, functionName: 'symbol' });
  console.log(tk, addr, 'decimals:', dec, 'symbol:', sym);
}

// ---- 3. v3 getPool matrix ----
console.log('== V3 GETPOOL MATRIX ==');
const v3pools = {};
for (const [tk, addr] of Object.entries(TOKENS)) {
  for (const fee of [100, 500, 3000, 10000]) {
    const pool = await rc({ address: V3_FACTORY, abi: factoryAbi, functionName: 'getPool', args: [addr, USDG, fee] });
    console.log(tk, 'fee', fee, '->', pool);
    if (pool !== '0x0000000000000000000000000000000000000000') v3pools[`${tk}-${fee}`] = pool;
  }
}

// ---- 4. state of existing v3 pools ----
console.log('== V3 POOL STATE ==');
const v3spot = {};
for (const [key, pool] of Object.entries(v3pools)) {
  const tk = key.split('-')[0];
  const s = await rc({ address: pool, abi: poolAbi, functionName: 'slot0' });
  const liq = await rc({ address: pool, abi: poolAbi, functionName: 'liquidity' });
  const t0 = await rc({ address: pool, abi: poolAbi, functionName: 'token0' });
  const usdgBal = await rc({ address: USDG, abi: erc20Abi, functionName: 'balanceOf', args: [pool] });
  const tokBal = await rc({ address: TOKENS[tk], abi: erc20Abi, functionName: 'balanceOf', args: [pool] });
  const sqrt = Number(s[0]) / 2 ** 96;
  const priceRaw = sqrt * sqrt; // token1_raw per token0_raw
  const usdgIsT0 = t0.toLowerCase() === USDG.toLowerCase();
  // human price USDG per token
  let usdgPerTok;
  if (usdgIsT0) usdgPerTok = 1 / (priceRaw * 1e-12); else usdgPerTok = priceRaw * 1e-12 ** -1 ? priceRaw * 1e12 : 0;
  if (!usdgIsT0) usdgPerTok = priceRaw * 1e-12; // token0=stock(18), token1=USDG(6): human USDG/stock = priceRaw * 10^(dec0-dec1)=10^12 -> wait
  // recompute carefully below in log
  const usdg_h = Number(formatUnits(usdgBal, 6));
  const tok_h = Number(formatUnits(tokBal, 18));
  console.log(key, pool, '| liquidity:', liq.toString(), '| sqrtPriceX96:', s[0].toString(), '| tick:', s[1], '| token0isUSDG:', usdgIsT0, '| usdgBal:', usdg_h, '| tokBal:', tok_h);
  if (usdgIsT0) {
    const p = 1 / (priceRaw * Math.pow(10, 6 - 18)); // USDG per token human
    v3spot[tk] = p;
    console.log('   spot USDG/token:', p, '| TVL est USDG:', usdg_h + tok_h * p);
  } else {
    const p = priceRaw * Math.pow(10, 18 - 6) ? priceRaw * Math.pow(10, 18 - 6) : 0;
    // token0=stock, token1=USDG: priceRaw = USDG_raw per stock_raw; human = priceRaw * 10^(18-6)
    const ph = priceRaw * 1e12;
    v3spot[tk] = ph;
    console.log('   spot USDG/token:', ph, '| TVL est USDG:', usdg_h + tok_h * ph);
  }
}

// ---- 5. v4 pools via StateView ----
console.log('== V4 POOLS (hookless) ==');
const tiers = [[100, 1], [500, 10], [3000, 60], [10000, 200]];
const ZERO = '0x0000000000000000000000000000000000000000';
const v4data = {};
for (const [tk, addr] of Object.entries(TOKENS)) {
  const [c0, c1] = addr.toLowerCase() < USDG.toLowerCase() ? [addr, USDG] : [USDG, addr];
  for (const [fee, ts] of tiers) {
    const poolId = keccak256(encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
      [c0, c1, fee, ts, ZERO]
    ));
    try {
      const s = await rc({ address: V4_STATE_VIEW, abi: stateViewAbi, functionName: 'getSlot0', args: [poolId] });
      if (s[0] === 0n) { console.log(tk, 'v4 fee', fee, 'NOT INITIALIZED (sqrtPrice=0)'); continue; }
      const liq = await rc({ address: V4_STATE_VIEW, abi: stateViewAbi, functionName: 'getLiquidity', args: [poolId] });
      const sqrt = Number(s[0]) / 2 ** 96;
      const priceRaw = sqrt * sqrt;
      const usdgIsC0 = c0.toLowerCase() === USDG.toLowerCase();
      const spot = usdgIsC0 ? 1 / (priceRaw * 1e-12) : priceRaw * 1e12;
      v4data[`${tk}-${fee}`] = { poolId, liquidity: liq.toString(), sqrtPriceX96: s[0].toString(), spot, usdgIsC0, c0, c1, ts };
      console.log(tk, 'v4 fee', fee, 'poolId', poolId, '| liquidity:', liq.toString(), '| sqrtPriceX96:', s[0].toString(), '| spot USDG/tok:', spot.toFixed(4));
    } catch (e) {
      console.log(tk, 'v4 fee', fee, 'getSlot0 ERROR:', e.shortMessage || e.message);
    }
  }
}

// ---- 6. v4 quoter depth for fee-3000 pools ----
console.log('== V4 QUOTES (USDG in, fee 3000) ==');
for (const tk of ['NVDA', 'SPY', 'AAPL', 'TSLA']) {
  const d = v4data[`${tk}-3000`];
  if (!d) { console.log(tk, 'no v4 3000 pool'); continue; }
  for (const usdgIn of [1000, 5000]) {
    const amt = BigInt(usdgIn) * 10n ** 6n;
    try {
      await sleep(PAUSE);
      const { result } = await client.simulateContract({
        address: V4_QUOTER, abi: v4QuoterAbi, functionName: 'quoteExactInputSingle',
        args: [{ poolKey: { currency0: d.c0, currency1: d.c1, fee: 3000, tickSpacing: d.ts, hooks: ZERO }, zeroForOne: d.usdgIsC0, exactAmount: amt, hookData: '0x' }],
      });
      const out = Number(formatUnits(result[0], 18));
      const implied = usdgIn / d.spot;
      const impact = (1 - out / implied) * 100;
      console.log(tk, 'v4-3000', usdgIn, 'USDG ->', out, tk, '| impact incl fee %:', impact.toFixed(4));
    } catch (e) {
      console.log(tk, 'v4-3000', usdgIn, 'USDG quote ERROR:', (e.shortMessage || e.message).slice(0, 200));
    }
  }
}

// ---- 7. v3 quotes: NVDA 1000/5000, QQQ 500/1000 ----
console.log('== V3 QUOTES ==');
for (const [tk, usdgIn] of [['NVDA', 1000], ['NVDA', 5000], ['QQQ', 500], ['QQQ', 1000]]) {
  try {
    await sleep(PAUSE);
    const { result } = await client.simulateContract({
      address: V3_QUOTER, abi: quoterV2Abi, functionName: 'quoteExactInputSingle',
      args: [{ tokenIn: USDG, tokenOut: TOKENS[tk], amountIn: BigInt(usdgIn) * 10n ** 6n, fee: 3000, sqrtPriceLimitX96: 0n }],
    });
    const out = Number(formatUnits(result[0], 18));
    const spot = v3spot[tk];
    const implied = usdgIn / spot;
    console.log(tk, 'v3-3000', usdgIn, 'USDG ->', out, tk, '| rawOut:', result[0].toString(), '| sqrtAfter:', result[1].toString(), '| impact incl fee %:', ((1 - out / implied) * 100).toFixed(4));
  } catch (e) {
    console.log(tk, 'v3-3000', usdgIn, 'USDG quote ERROR:', (e.shortMessage || e.message).slice(0, 200));
  }
}

// ---- 8. NVDA v3 vs v4 spot divergence ----
console.log('== NVDA V3 vs V4 SPOT ==');
if (v3spot.NVDA && v4data['NVDA-3000']) {
  const div = (v4data['NVDA-3000'].spot / v3spot.NVDA - 1) * 100;
  console.log('v3 spot:', v3spot.NVDA, '| v4 spot:', v4data['NVDA-3000'].spot, '| divergence %:', div.toFixed(5));
}
console.log('DONE');
