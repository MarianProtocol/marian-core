# Robinhood Chain — live verification findings

**Verified live 2026-07-15** by parallel verification agents, each adversarially re-checked by an independent critic agent (all verdicts: sound). Raw scripts + outputs: `docs/evidence/2026-07-15/`. Every figure below has a reproducible artifact; snapshots are point-in-time — re-read live values at runtime, never trust these numbers in code.

## Chain identity & liveness

| Fact | Value | Evidence |
|---|---|---|
| Mainnet chain ID | **4663** (`0x1237`) | `eth_chainId` on `rpc.mainnet.chain.robinhood.com` |
| Testnet chain ID | **46630** (`0xb626`) — settles the 46630-vs-46646 discrepancy; the aggregator listing 46646 is wrong | `eth_chainId` on `rpc.testnet.chain.robinhood.com` |
| Mainnet liveness | Block 10,405,321 at check, 40s old; critic re-check found +1,671 blocks minutes later | `eth_getBlockByNumber` |
| Gas price | ~0.059 gwei (`eth_gasPrice` 59,038,000 wei) — cents-per-tx territory | `eth_gasPrice` |
| Finality | Sub-second sequencer soft-confirm; Ethereum-inherited finality ~13 min after L1 posting | docs.robinhood.com/chain/transaction-finality |
| Gas token | ETH; fee = L2 execution + L1 data fee | docs.robinhood.com/chain/gas-and-fees |

## Contracts (all verified: code on-chain AND address matches docs.robinhood.com/chain/contracts)

- **WETH** `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` (2202 B code)
- **USDG** `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` — **6 decimals, NOT 18** ⚠️ (verified `decimals()`; any quote-side math assuming 18 is off by 1e12)
- Stock tokens AAPL/NVDA/TSLA + ETFs SPY/QQQ: symbols match, **18 decimals**, identical beacon-proxy bytecode → beacon `0xe10b6f6b275de231345c20d14ab812db62151b00`
- **Permit2** at canonical `0x000000000022D473030F116dDEE9F6B43aC78BA3`; **L2 Multicall** `0x2cAC2D899eCC914d704FeaAE33ac1bF36277DaD1`
- Full canonical table now spans **27 tokens** (20 stocks + 5 ETFs + WETH/USDG); the 7 addresses in the build plan all match exactly; none removed. Address-keyed registry: `config/assets.yaml`.

## Multiplier (ERC-8056 "Scaled UI Amount Extension") — the engine-math-critical bit

- Getter confirmed live: **`uiMultiplier()`**, selector `0xa60bf13d` — returns `1e18` (= 1.0, no scaling active) on AAPL/NVDA/TSLA as of 2026-07-15.
- Related getters per official docs: `newUIMultiplier()`, `effectiveAt()` (pending changes), `oraclePaused()` (advisory corporate-action pause flag).
- **The Chainlink oracle price is multiplier-adjusted** (`latestRoundData()` returns the full adjusted value); raw AMM pool prices are per raw token → normalize: `chain_price_per_share = pool_price_per_raw_token / uiMultiplier`.

## Oracles (Chainlink)

- Robinhood docs deliberately list **no feed addresses** — source of truth is the Chainlink registry (`docs.chain.link/data-feeds/price-feeds/addresses?network=robinhood`, 55 feeds). **Read the registry at runtime; never hardcode.**
- Point-in-time proxies (2026-07-15): AAPL `0x6B22A786bAa607d76728168703a39Ea9C99f2cD0`, NVDA `0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15`, TSLA `0x4A1166a659A55625345e9515b32adECea5547C38`, SPY `0x319724394D3A0e3669269846abE664Cd621f9f6A`, QQQ `0x80901d846d5D7B030F26B480776EE3b29374C2ae`.
- Params: 8 decimals, heartbeat 86,400s, deviation 0.5%. **Feeds update 24/5 following market hours and pause during corporate actions** — confirms rule 9: a weekend "spread" vs a stale feed is not tradable evidence. Critic verified AAPL feed live: `latestRoundData()` → $317.60.

## Uniswap on Robinhood Chain (v2/v3/v4/UniswapX live since 2026-07-02)

Addresses from **developers.uniswap.org** (docs.uniswap.org now 302-redirects to the app; Robinhood's docs exclude Uniswap deployments), corroborated on-chain (bytecode present, Blockscout-verified factory, working calls):

| Contract | Address |
|---|---|
| v3 Factory | `0x1f7d7550b1b028f7571e69a784071f0205fd2efa` |
| v3 QuoterV2 | `0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7` |
| SwapRouter02 | `0xcaf681a66d020601342297493863e78c959e5cb2` |
| Universal Router | `0x8876789976decbfcbbbe364623c63652db8c0904` |
| v3 NPM | `0x73991a25c818bf1f1128deaab1492d45638de0d3` |
| v4 PoolManager | `0x8366a39cc670b4001a1121b8f6a443a643e40951` |
| v4 StateView | `0xf3334192d15450cdd385c8b70e03f9a6bd9e673b` |
| v4 Quoter | `0x8dc178efb8111bb0973dd9d722ebeff267c98f94` |

Uniswap ships an AI skill library: `npx skills add Uniswap/uniswap-ai` (swap-integration, v4-sdk-integration, swap-planner, liquidity-planner) — evaluate in Phase 1.

## Liquidity survey & asset selection (Phase 0.3) — measured, not assumed

v3 `getPool(token, USDG, fee)` across fees {100, 500, 3000, 10000} + v4 hookless pools via StateView, quoted via the canonical quoters (USDG→token, cost vs spot **including** the LP fee):

| Ticker | v3 pool | v4 pools (hookless) | $1k cost | $5k cost | Holders |
|---|---|---|---|---|---|
| **NVDA** | ✅ funded, ~$33.6k TVL (fee 3000) | 3000 (liq 5.08e16 — deepest on chain) + 10000 | **0.48%** | **1.15%** | 9,747 |
| SPY | none | 3000 + 10000 | 0.54% | 1.52% | 2,532 |
| AAPL | none | 500 + 3000 + 10000 | 0.77% | 2.62% | 9,498 |
| TSLA | exists, **zero liquidity** | 3000 + 10000 | 0.85% | 2.75% | 6,649 |
| QQQ | $466 dust (drains at $500) | 10000 only (unquotable at $500) | — | — | 274 |

**Selected: NVDA** (see `config/assets.yaml` + decision log). Best depth at every size; at selection time also the only asset with **two independently funded venues** (v3 + v4).

> ⚠️ **Update 2026-07-20:** the NVDA **v3 pool was fully drained** (liquidity/balances → 0; the LP withdrew the whole ~$33.6k). The v3↔v4 intra-chain surface is therefore dark, and the v3 pinned-pool cross-check is gone. NVDA stays selected — its **v4** pool remains the deepest stock-token pool on the chain — but the live chain signal is now **v4 + the Chainlink oracle cross-check** (oracle↔v4), not v3↔v4. See `docs/decisions.md` 2026-07-20.

## Endpoint status probes

| Endpoint | Status |
|---|---|
| Mainnet RPC | ✅ live (public, rate-limited — keyed provider still needed for sustained use) |
| Testnet RPC | ✅ live (~fast blocks) |
| Testnet faucet | ⚠️ exists, but behind a Vercel bot-challenge (429 to CLI) — browser required |
| Mainnet Blockscout + API | ✅ 200, live stats (avg block time ~101ms, ETH $1,891.89 at check) |
| Robinhood Trading MCP | ✅ exists, 401 auth-gated — see `docs/mcp-findings.md` (note the `internal` scope caveat) |

## Wallet state (trading EOA `0xc8c5A061Ca3E8F80b9364D08908026AC2ac76539`)

- ETH: **0.00790648** (~$14.95 at check) — gas only
- USDG: **0** · stock tokens: **0** across AAPL/NVDA/TSLA/SPY/QQQ
- ⚠️ **Funding gap:** the wallet holds no quote-side (USDG) inventory, so no swap can execute until some ETH is converted or USDG is deposited. At ~0.06 gwei gas, the ETH on hand covers thousands of transactions — the constraint is inventory, not gas. Decision logged in `docs/decisions.md`.
