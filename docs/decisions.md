# Decisions & dead-ends

Every assumption, decision, and blocked path, newest first. External claims cite primary sources.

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
