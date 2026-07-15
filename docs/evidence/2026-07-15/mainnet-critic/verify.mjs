import { toFunctionSelector, formatEther, hexToString } from 'viem';

const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let id = 0;
async function rpc(method, params) {
  await sleep(320);
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  });
  const j = await res.json();
  if (j.error) return { error: j.error };
  return { result: j.result };
}

const ADDR = {
  WETH: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
  USDG: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
  AAPL: '0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9',
  NVDA: '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC',
  TSLA: '0x322F0929c4625eD5bAd873c95208D54E1c003b2d',
  SPY: '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C',
  QQQ: '0xD5f3879160bc7c32ebb4dC785F8a4F505888de68',
  PERMIT2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
};
const WALLET = '0xc8c5A061Ca3E8F80b9364D08908026AC2ac76539';

const SEL_SYMBOL = toFunctionSelector('function symbol() view returns (string)');
const SEL_DECIMALS = toFunctionSelector('function decimals() view returns (uint8)');
const SEL_BALANCEOF = toFunctionSelector('function balanceOf(address) view returns (uint256)');
const SEL_UIMULT = toFunctionSelector('function uiMultiplier() view returns (uint256)');
console.log('SELECTORS', JSON.stringify({ symbol: SEL_SYMBOL, decimals: SEL_DECIMALS, balanceOf: SEL_BALANCEOF, uiMultiplier: SEL_UIMULT }));

function decodeString(hex) {
  // ABI-encoded dynamic string: offset(32) len(32) data
  try {
    const body = hex.slice(2);
    const len = parseInt(body.slice(64, 128), 16);
    const data = body.slice(128, 128 + len * 2);
    return Buffer.from(data, 'hex').toString('utf8');
  } catch (e) { return `DECODE_ERR:${e.message}`; }
}

// 1. chainId
const cid = await rpc('eth_chainId', []);
console.log('CHAINID raw:', JSON.stringify(cid), '-> dec:', cid.result ? parseInt(cid.result, 16) : 'ERR');

// 2. latest block
const blk = await rpc('eth_getBlockByNumber', ['latest', false]);
if (blk.result) {
  const num = parseInt(blk.result.number, 16);
  const ts = parseInt(blk.result.timestamp, 16);
  const now = Math.floor(Date.now() / 1000);
  console.log('BLOCK number:', num, 'timestamp:', ts, 'age_s:', now - ts, 'baseFee:', blk.result.baseFeePerGas);
} else {
  console.log('BLOCK ERR', JSON.stringify(blk));
}

// 3. code at each address
for (const [name, addr] of Object.entries(ADDR)) {
  const c = await rpc('eth_getCode', [addr, 'latest']);
  if (c.result) {
    const bytes = (c.result.length - 2) / 2;
    console.log(`CODE ${name} ${addr} len_bytes: ${bytes} first10: ${c.result.slice(0, 22)}${bytes>0?'':' <EMPTY>'}`);
    if (['AAPL','NVDA','TSLA','SPY','QQQ'].includes(name)) {
      const hasBeacon = c.result.toLowerCase().includes('e10b6f6b275de231345c20d14ab812db62151b00');
      console.log(`  ${name} contains beacon e10b6f6b...b00: ${hasBeacon}`);
    }
  } else console.log(`CODE ${name} ERR`, JSON.stringify(c));
}

// 4. symbol + decimals for the 6 ERC20s
for (const name of ['USDG','AAPL','NVDA','TSLA','SPY','QQQ']) {
  const addr = ADDR[name];
  const s = await rpc('eth_call', [{ to: addr, data: SEL_SYMBOL }, 'latest']);
  const d = await rpc('eth_call', [{ to: addr, data: SEL_DECIMALS }, 'latest']);
  const sym = s.result ? decodeString(s.result) : `ERR:${JSON.stringify(s.error)}`;
  const dec = d.result ? parseInt(d.result, 16) : `ERR:${JSON.stringify(d.error)}`;
  console.log(`ERC20 ${name} symbol: "${sym}" decimals: ${dec} (raw symbol ret: ${s.result ? s.result.slice(0,10)+'...'+s.result.slice(-64) : 'n/a'}) (raw decimals ret: ${d.result})`);
}

// 5. uiMultiplier on AAPL, NVDA, TSLA
for (const name of ['AAPL','NVDA','TSLA']) {
  const m = await rpc('eth_call', [{ to: ADDR[name], data: SEL_UIMULT }, 'latest']);
  if (m.result && m.result !== '0x') {
    const v = BigInt(m.result);
    console.log(`UIMULT ${name} raw: ${m.result} -> ${v.toString()} (formatEther: ${formatEther(v)})`);
  } else {
    console.log(`UIMULT ${name} FAILED/EMPTY: ${JSON.stringify(m)}`);
  }
}

// 6. wallet ETH balance
const bal = await rpc('eth_getBalance', [WALLET, 'latest']);
if (bal.result) {
  const wei = BigInt(bal.result);
  console.log(`WALLET_ETH raw: ${bal.result} wei: ${wei.toString()} eth: ${formatEther(wei)}`);
} else console.log('WALLET_ETH ERR', JSON.stringify(bal));

// 7. wallet token balances
const padded = WALLET.slice(2).toLowerCase().padStart(64, '0');
for (const name of ['USDG','AAPL','NVDA','TSLA','SPY','QQQ']) {
  const b = await rpc('eth_call', [{ to: ADDR[name], data: SEL_BALANCEOF + padded }, 'latest']);
  if (b.result) {
    console.log(`WALLET_TOKEN ${name} raw: ${b.result} -> ${BigInt(b.result).toString()}`);
  } else console.log(`WALLET_TOKEN ${name} ERR`, JSON.stringify(b));
}

// 8. gas price
const gp = await rpc('eth_gasPrice', []);
if (gp.result) {
  const wei = BigInt(gp.result);
  console.log(`GASPRICE raw: ${gp.result} wei: ${wei.toString()} gwei: ${Number(wei) / 1e9}`);
} else console.log('GASPRICE ERR', JSON.stringify(gp));

console.log('DONE');
