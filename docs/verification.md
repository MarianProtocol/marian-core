# Verification ledger

Every Phase 0+ claim with its evidence artifact. Build rule: a claim without an artifact is treated as unverified.

## 2026-07-15 — Phase 0 live verification (orchestrated, 4 verifiers + 4 adversarial critics, all "sound")

| # | Claim | Method | Artifact | Critic |
|---|---|---|---|---|
| 1 | Mainnet chain ID = 4663; chain live (~100ms blocks) | `eth_chainId`, `eth_getBlockByNumber` | `docs/evidence/2026-07-15/rpc-verify/` | CONFIRMED (independent re-run; +1,671 blocks between probes) |
| 2 | Testnet chain ID = **46630** (aggregator's 46646 wrong) | `eth_chainId` on testnet RPC | build-plan §1.2 residual settled | CONFIRMED |
| 3 | All 7 plan addresses have code AND match docs.robinhood.com/chain/contracts (full table now 27 tokens) | `eth_getCode` + fresh docs fetch | `rpc-verify/`, `docs-verify/` | CONFIRMED |
| 4 | USDG = **6 decimals**; stock tokens = 18 | `decimals()` eth_call | `rpc-verify/` | CONFIRMED |
| 5 | `uiMultiplier()` (0xa60bf13d) works; = 1.0 on AAPL/NVDA/TSLA today; oracle price is multiplier-adjusted | eth_call + docs quote | `rpc-verify/`, `docs-verify/` | CONFIRMED (selector independently re-derived) |
| 6 | Chainlink feeds: registry-sourced proxies, 8 dec, 24/5 cadence, corporate-action pause | Chainlink registry + rdd JSON + live `latestRoundData()` (AAPL $317.60) | `docs-verify/` | CONFIRMED |
| 7 | RHJ restricted = US/Canada/UK/Switzerland + 11 prohibited; **UAE claim refuted**; **BVI absent from both lists** (implicitly eligible; no affirmative list exists) | fresh fetch of docs.robinhood.com/rhj/restricted-jurisdictions | `docs-verify/` | CONFIRMED incl. both negative findings |
| 8 | Agentic MCP endpoint exists, 401 OAuth-gated; coverage = long equities + options only; crypto NOT live; desktop-only onboarding; trades confined to Agentic account | endpoint probe + support-article fetches | `docs-verify/` + mcp-findings.md | CONFIRMED |
| 9 | Uniswap v2/v3/v4/X live on 4663 (2026-07-02); deployment addresses via developers.uniswap.org, corroborated on-chain | docs fetch + `eth_getCode` + Blockscout verified-contract | `uni-liq/`, `venue-critic/` | CONFIRMED |
| 10 | Pool survey: NVDA only funded v3 pool (~$33.6k); v4 hookless pools on all 5 candidates; NVDA v4-3000 deepest (0.48% cost at $1k incl fee) | 20-cell getPool matrix + StateView + quoter simulations | `uni-liq/result.json`, `uni-liq/v4quotes.json` | CONFIRMED (exact pool-address matrix reproduced) |
| 11 | **Asset selected: NVDA** (depth at every size, two funded venues, most holders 9,747) | measured comparison | `config/assets.yaml` | CONFIRMED |
| 12 | Trading EOA: 0.00790648 ETH (~$14.95), **zero USDG, zero tokens** — inventory gap before any swap | `eth_getBalance` + `balanceOf` ×6 | `rpc-verify/` | CONFIRMED to the exact wei |

## 2026-07-15 (later) — Tier A closures

| # | Claim | Method | Artifact |
|---|---|---|---|
| 13 | Keyed Alchemy RPC live for chain 4663 | `eth_chainId` = 0x1237 via `robinhood-mainnet.g.alchemy.com` | session log; key in env file (never committed) |
| 14 | Wallet funded with USDG: 5.783812 USDG (raw 0x584104), ETH 0.00489 | `balanceOf` + `eth_getBalance` on keyed endpoint | session log, 2026-07-15 |

## Outstanding (blocked / human)

- **MCP OAuth + `tools/list` capture** — owner completes near test time. ⚠️ Critic note: protected-resource metadata advertises `scopes_supported=["internal"]`; verify public clients can actually authorize.
- **BVI definitive eligibility** — needs Base Prospectus / Final Terms (counsel); docs-level answer is "not restricted, not prohibited."
- **Faucet** (testnet ETH) — browser-only; needed only if we exercise testnet paths.
- Cap schedule owner/contact/date placeholders — fill before Phase 3.
- Inventory note: 5.78 USDG supports observe + sub-$5 drills only; top up before larger Phase 3 round-trips.
