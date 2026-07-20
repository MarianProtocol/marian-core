# Decisions & dead-ends

Every assumption, decision, and blocked path, newest first. External claims cite primary sources.

## 2026-07-20 — LIVE FINDING: the NVDA v3 pool has been fully drained ($33.6k → $0)
Probed live during Phase 2 verification (block ~14.67M): v3 pool `0xB944cec3…` active `liquidity()=0`, USDG balance `0.00`, NVDA balance `0.0000` — the entire Phase-0 position (2026-07-15: liq 2.855e15, ~23,602 USDG + 47.39 NVDA) was withdrawn. `slot0` still returns a stale price (tick 223290 → ~$200.96/share) but there is nothing to trade, so QuoterV2 reverts at every size ("Unexpected error"). **Consequences:**
- The **v3↔v4 intra-chain arb surface is dark** — it was NVDA's unique Phase-0 advantage and no longer exists on-chain. The engine handles it honestly (spot read from slot0, sim classified `revert:`, surface killed with `sim-unavailable`/`costs-missing`, `valid=false`), so no code fix is required, but the flagship no-app-leg surface currently emits no net.
- Structural insight: on this chain **v4 is where stock-token liquidity lives; v3 stock pools are ephemeral/unfunded** (Phase 0 already found NVDA was the *only* funded v3 pool; now zero are). NVDA remains the right asset — its v4 pool is still the deepest on-chain (0.30% impact at $10) — so the v4-primary design stands; the v3 pinned-pool cross-check (rule 3) needs replacing.
- **Recommended next (Phase 2.1):** add the **oracle↔v4 surface** — Chainlink multiplier-adjusted equity price vs v4 pool per-share — which the build plan §1.3 explicitly names as the signal cross-check. It is fully live, needs neither the app leg nor v3, and right now reads tight (oracle $205.59 vs v4/sh $205.44, 0.07%). This becomes the primary live chain signal while v3 is empty.
- Minor: a reader could over-read the ghost `v3↔v4 gross=+2.23%` (stale v3 spot vs live v4); it is already `valid=false` with clear reasons, but consider suppressing gross when a leg's pool is empty.

## 2026-07-20 — Phase 2 landed (workflow builders lost structured output; work verified independently)
The Phase 2 build workflow's two Build-phase agents failed to emit valid structured output (retry cap) and the integration agent's report came back as a stub, BUT the code landed on disk and was verified two ways: the workflow's 3 adversarial critics (live re-run, zero-mock/provenance, math/robustness — all fix-claims CONFIRMED with live artifacts) AND an independent supervisor gate (typecheck clean; 98 unit + 39 live tests green; live observe run producing a correct ledger line). New files: `src/connectors/{reference-app,app-leg,rpc}.ts`, `src/util/market-calendar.ts`, `tests/{observe,reference-app}.test.ts`. All 11 review findings resolved (verified). Recording the workflow anomaly for the log; the deliverable itself is sound.

## 2026-07-20 — Code review (multi-agent, adversarially verified): no money bugs
5-dimension review (money-math, correctness, robustness, safety/zero-mock, simplification) of all Phase 0–1 code, every finding independently verified by a refuter. **Result: zero correctness/decimals/orientation/sign bugs survived** — the money math (sqrtPriceX96 orientation, USDG-6/token-18, multiplier direction, leg signs) was re-derived from first principles and confirmed. 11 low-severity quality/robustness findings confirmed, folded into Phase 2 as required fixes: (1) v3↔v4 net double-counts the LP fee (~0.6pp, safe false-negative bias, but fix: make impact fee-exclusive); (2) sell leg costed with a buy-side sim (add token→USDG sell quote); (3,6) ledger drops `simError` and `gasUsd` (persist both); (4) quoter try/catch conflates revert vs transport error; (5) two divergent RPC clients (uniswap's is un-batched/un-chained → share one); (7) sqrtPrice math duplicated, production copy untested (consolidate on the tested engine fn); (8) `config.caps` typed with only 2 of 9 YAML sections (fully typed now); (9) `--interval` accepted 0/overflow (guarded now: 1000–3600000ms); (10) registry-fetch failure un-cached (add negative-cache); (11) continuous loop retries with no backoff and no in-band ledger marker (add both). Supervisor already applied #8, #9 and the contract changes below.

## 2026-07-20 — App leg: owner-authorized "reference mode" (scoped zero-mock exception)
**Problem:** the Robinhood individual account exists but is **pending application review**, so the Agentic account can't be opened and MCP OAuth can't be completed. Confirmed live (WebFetch of Robinhood's agentic-trading-overview + Claude Code MCP docs, 2026-07-20): **Robinhood provides no sandbox/testnet/demo** — there is no official pre-approval path. Owner directive: build a *working* (not dead) app-leg stub so Phase 2+ proceeds, then regression-test and flip to live once approved.

**Decision — a mode-switchable app-leg connector, kept inside hard rule 3 (zero mocks):**
- `MARIAN_APP_LEG_MODE=reference` (default now) | `live` (once OAuth exists).
- **live** = existing `RobinhoodMcpClient` (real Robinhood MCP, real OAuth). Unchanged.
- **reference** = `ReferenceAppLegClient`: price is **real public NVDA equity data** (Yahoo v8 chart, keyless, verified reachable 2026-07-20 — `regularMarketPrice`/`regularMarketTime`); session state computed from the **real** market clock/calendar. **This is not a mock:** real data from a real venue, honestly labeled. On fetch failure it reports `disconnected` with a reason — it NEVER fabricates a price.
- **Bright line preserved:** order tools (preview/place/cancel) are **hard-disabled** in reference mode and throw — there are NO simulated fills anywhere. That is the part of the zero-mock rule that protects real funds, and it is untouched.
- **Provenance in the type system:** `AppQuote` gained `source: 'robinhood-mcp'|'reference-feed'|'none'` and `executable: boolean`; `LedgerLine.app` records both. App↔chain surfaces built from a reference price show **real numbers** but carry reason `app-reference-nonexecutable` and never count as a tradeable/green signal. The v3↔v4 surface is unaffected (fully live, no app leg).
- **Regression plan:** when the account clears review → set `MARIAN_APP_LEG_MODE=live`, complete OAuth, capture the real `tools/list`, and diff reference-vs-live behavior before arming anything.

Contract changes made by supervisor (types.ts/config.ts, this commit): AppQuote provenance fields; LedgerLine gains `simError` per venue, `gasUsd`, enriched `app`, and an in-band `error` marker; full `CapSchedule` typing; `appLegMode` + `referenceEquity` config.

## 2026-07-15 — Phase 1 shipped: live-read pipeline green end-to-end
Built by 4 parallel owner-agents + integration agent, verified by 3 adversarial critics (all sound; reports in the session workflow journal). 58/58 pure unit tests, 4/4 live-chain integration tests, `observe --once` streaming real ledger lines. Notable engineering decisions and critic-driven outcomes:
- **Hardening (post-critic, supervisor-applied):** `computeSurface` now rejects non-finite/≤0 legs (`leg-a/b-invalid`) and non-finite costs (`costs-invalid`) instead of emitting NaN; `checkValidity` fires `*-clock-skew` reasons for future timestamps beyond 5s. Tests added (58 total).
- **Deferred to Phase 2 (needs a types change):** validity/engine consumption of *pending* multiplier changes (`newUIMultiplier()`/`effectiveAt()`) — near a corporate action the engine should refuse to trade across `effectiveAt`. Recorded as a Phase 2 requirement.
- **Live finding — `newUIMultiplier()`/`effectiveAt()` return current-multiplier/0 when nothing is scheduled** (they do NOT revert); `effectiveAt==0` maps to `pending=null`.
- **Live finding — oracle cadence vs cap schedule:** the NVDA Chainlink feed is deviation-triggered (0.5%/24h heartbeat) and routinely goes 5–20+ min between writes in quiet periods, so with `oracle_max_age_s: 300` the v3↔v4 surface frequently reads `valid=no [oracle-stale]` mid-session (both valid and stale states were observed live). This is the signed cap working as designed. **Owner decision available:** raise `oracle_max_age_s` in cap_schedule.yaml if 300s proves too strict for signal generation; agents will not change it.
- **Conservative cost model (documented in observe.ts):** LP fees are effectively double-counted (both in `lpFeePctTotal` and inside the quoter sims' `impactPctInclFee`) → net spread reads ~0.6pp worse than reality; acceptable for observe-only, refine at Phase 2/3. Gas uses a flat $0.02 fallback until an ETH/USD source is wired. Impact uses two buy-side sims as the round-trip proxy.
- **Ledger semantics:** `v3.spot`/`v4.spot` are USDG per raw token; console shows per-share (÷ multiplier). Identical while multiplier = 1.0.

## 2026-07-15 — Phase 1 stack: standalone TypeScript service (Hummingbot fork rejected)
§1.6 decision (a) closed: **no Hummingbot fork.** The base repo was empty, all three connectors are bespoke, the Streamlit dashboard is deprecated, and viem (used for all Phase 0 verification) is TS-native — one language across core and the Phase 4 web app. Full rationale + module contract: `docs/architecture.md`. Gateway remains the §1.6(b) fallback for execution (Phase 3 decision). Condor-compatibility preserved by keeping Marian's future MCP-server surface clean.

## 2026-07-15 — Tier A updates: keyed RPC supplied, wallet funded with USDG
Owner supplied an Alchemy endpoint for chain 4663 (`robinhood-mainnet.g.alchemy.com`, key in the env file) — verified live (chainId 0x1237). Wallet now holds **5.783812 USDG** + 0.00489 ETH (verified via `balanceOf`/`eth_getBalance` on the keyed endpoint). Inventory is micro-scale: Phase 3 drills must size ≤ ~$5 notional (within cap_schedule's `drill_trade_notional_usd: 10`). Remaining Tier A: Robinhood MCP OAuth only.

## 2026-07-15 — Phase 0.3: asset = NVDA; venue = Uniswap v4 primary, v3 secondary
Measured live (artifacts in `docs/evidence/2026-07-15/`, adversarially verified): NVDA has the best depth at every size ($1k costs 0.48% incl fee on v4-3000 vs SPY 0.54%, AAPL 0.77%, TSLA 0.85%), the only funded v3 pool (~$33.6k TVL), and the most holders (9,747). QQQ is untradeable at size. **Execution: v4 (Quoter/Universal Router) primary; v3 pinned pool as the rule-3 live cross-check.** Dead-end recorded: docs.uniswap.org 302-redirects to the app — deployment addresses came from developers.uniswap.org, corroborated by on-chain code + Blockscout verification + working calls.

## 2026-07-15 — New finding: intra-chain v3↔v4 arb surface (NVDA only)
NVDA's funded v3 and v4 pools price independently; measured spot divergence ±0.02% with sign flips between probes. This is a **two-venue arb surface entirely inside the chain leg** — both venues eligible NOW for a non-US operator, no app leg required. It's small (sub-fee at current snapshots) but it means Phase 2's observe engine should watch three surfaces from day one: app↔v4, app↔v3, v3↔v4. Potentially the first live pair that needs no §2 convergence trigger.

## 2026-07-15 — Eligibility facts (fresh RHJ fetch, critic-confirmed)
Restricted: **US, Canada, UK, Switzerland**. The build plan's "UAE restricted" claim is **refuted** — UAE appears nowhere on the page. Prohibited-investor list: Cuba, Belarus, Iran, North Korea, Russia, Syria, Ukraine, South Sudan, Sudan, Myanmar, Venezuela. **BVI is absent from both lists** → implicitly eligible; no affirmative list exists, definitive answer lives in the Base Prospectus / Final Terms (counsel item, before Phase 3). Agentic Trading: long equities + options only today, crypto NOT live (watchlist-only), desktop-only onboarding, US-account requirement ("US-only" is inferred, not stated verbatim).

## 2026-07-15 — Wallet inventory gap (owner decision needed before Phase 3, not blocking 1–2)
The trading EOA holds 0.0079 ETH (~$15) and **zero USDG**. Gas is ~0.06 gwei so ETH covers thousands of txs — but no swap can execute without quote-side inventory. Options when Phase 3 arrives: (a) swap ~half the ETH→USDG on-chain (that swap is itself the first live drill), or (b) owner deposits USDG. Owner has cleared the wallet's funds for test use. Cap schedule's `drill_trade_notional_usd: 10` fits either way.

## 2026-07-15 — Engine-math constants locked by live verification
USDG is **6 decimals** (not 18 — a silent 1e12 bug otherwise). Stock tokens 18 decimals. `uiMultiplier()` selector `0xa60bf13d`, currently 1.0, with `newUIMultiplier()`/`effectiveAt()`/`oraclePaused()` companions. Chainlink feeds are multiplier-adjusted, 8 decimals, 24/5 cadence, pause on corporate actions — read addresses from the Chainlink registry at runtime, never hardcode (their own instruction).

## 2026-07-15 — Project naming: Marian, not Maiden
The build plan (v3) used "Maiden" / maiden.sh. Owner decision 2026-07-15: the product, domain, and repos are **Marian** — marian.sh, hello@marian.sh, repos `marian-core` + `marian-web` under the `MarianProtocol` account. All branding, including anything derived from Hummingbot, is Marian-named. Where the build plan says "maiden", read "marian".

## 2026-07-15 — Repo baseline: empty, scaffold from scratch
`MarianProtocol/MaidAIMarian` (renamed in-place to `marian-core`, GitHub redirects the old name) was an **empty repository** — no existing code, no Hummingbot fork. Consequence: the §1.6 "does the Hummingbot fork earn its keep?" question now defaults to **standalone service** unless Phase 1 finds a concrete reason to fork; there is no existing fork to preserve. Decision recorded as pending final Phase 1 confirmation.

## 2026-07-15 — Tier A credential state at build entry
- GitHub: `gh` authenticated as `MarianProtocol` (ADMIN on this repo). Token lacks `workflow` scope — refresh needed before pushing GitHub Actions files.
- Chain wallet: funded EOA supplied by owner (trading inventory only, ~$14 total; owner cleared it for micro test trades). Address on record in `docs/verification.md` once balances are captured.
- RPC: public endpoints for dev. **Keyed provider (Alchemy/QuickNode) not yet supplied — needed before sustained observe runs (Phase 2).**
- Robinhood MCP OAuth: **pending, owner will complete near testing time.** App leg is observe-only until then (this matches §2 anyway: Agentic Trading is US-only as of writing).
- cap_schedule.yaml: supplied, but `owner`/`owner_contact`/`signed_date` are placeholders — must be filled before Phase 3 live drills.
- Domain/hosting: marian.sh registered (Hostinger, expires 2027-07-14); DNS zone live, Hostinger mail configured; no website provisioned yet (Phase 4 task, via Hostinger MCP).

## 2026-07-15 — Open items tracked
- Uniswap Trading API: whether an API key is required for chain 4663 — Phase 0/1 verification.
- Gateway vs Uniswap Trading API for the chain leg — Phase 1 decision (§1.6b).
- BVI on the RHJ eligible list — Phase 0.4 (owner-confirmed against docs.robinhood.com/rhj; verification evidence in chain-findings).
- Affiliate program (affiliates.robinhood.com) signup — human task, Phase 0.4.
