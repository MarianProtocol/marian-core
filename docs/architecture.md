# Architecture — cross-team contract (frozen; changes require a decisions.md entry)

## Stack decision (2026-07-15, Phase 1)
**Standalone TypeScript/Node service** — not a Hummingbot fork. Rationale: the base repo was empty (no fork to preserve), all three connectors are bespoke, the Streamlit dashboard is deprecated, and viem (already used for all Phase 0 verification) is TypeScript-native; one language spans core and the Phase 4 Next.js web app. Hummingbot Gateway remains the fallback if the Uniswap execution path hits a wall (Phase 3 decision). Runtime: Node ≥20, deps: `viem`, `yaml`; dev: `typescript`, `tsx`, `vitest`. **No mocking libraries, ever** (zero-mock rule; CI denylist).

## Module map & ownership

```
src/types.ts            frozen interfaces (this contract) — supervisor-owned
src/config.ts           env file parse (no dotenv dep), assets.yaml + cap_schedule.yaml loaders — supervisor-owned
src/connectors/chain.ts    RobinhoodChainClient (viem): chainId assert, uiMultiplier()/newUIMultiplier()/effectiveAt()/
                           oraclePaused(), Chainlink registry fetch + latestRoundData(), balances, gas price
src/connectors/uniswap.ts  UniswapVenue: v4 (StateView spot + Quoter sim) and v3 (slot0 spot + QuoterV2 sim) live quotes
src/connectors/mcp.ts      RobinhoodMcpClient shell: OAuth-ready session state machine, tools/list discovery + mapping
                           (config-overridable, NEVER hardcoded tool names). status='disconnected' until OAuth exists;
                           it never fabricates data.
src/engine/spread.ts       PURE functions: sqrtPriceX96→price (decimals-aware), multiplier normalization,
                           gross/net spread after LP fees + gas + measured impact
src/engine/validity.ts     PURE functions: staleness/validity per cap_schedule.signal_validity + oraclePaused
src/service/observe.ts     observe-only loop: poll chain+venues (+app leg status) → compute all three surfaces →
                           JSONL ledger (data/runtime/, gitignored) + console line. ZERO order paths.
src/index.ts               CLI: `marian observe [--once] [--interval <ms>]`
tests/spread.test.ts       pure math: multiplier ≠ 1, USDG 6-dec vs token 18-dec, price inversion by token order
tests/validity.test.ts     staleness windows, paused oracle, missing app leg
tests/live-read.test.ts    integration against LIVE chain via keyed RPC (real reads, no fixtures — zero-mock by definition)
```

## Frozen interfaces
See `src/types.ts` — builders code against it; it is the single source of truth for cross-module shapes.

## Invariants (engine math)
1. `chain_price_per_share = pool_price_usdg_per_raw_token / uiMultiplier` — the oracle already incorporates the multiplier; raw AMM prices do not.
2. USDG = 6 decimals, stock tokens = 18. sqrtPriceX96 conversion must take BOTH into account and handle token ordering (v3 NVDA pool: token0=USDG; v4: currency0=USDG since 0x5fc5… < 0xd060…).
3. Surfaces: `app-v4`, `app-v3` (invalid while MCP disconnected — reported as invalid with reason, never fabricated), `v3-v4` (fully live today).
4. Net spread = gross − LP fees (both legs) − gas (USD) − measured impact at trade size. USDG treated as 1 USD for observe display, marked distinctly in the ledger (`quote_ccy: "USDG"`).
5. Validity kills a signal, never adjusts it: stale oracle (> `oracle_max_age_s`), `oraclePaused()`, stale pool read (> `pool_quote_max_age_s`), missing leg. Weekend rule falls out of feed age automatically (feeds are 24/5).
6. Phase 1 is read-only: the wallet **private key is never loaded** — `config.ts` exposes the address only; order paths do not exist in this codebase yet.

## Ledger format (JSONL, one line per poll)
`{ ts, block, oracle: {price, ageS, paused}, multiplier, v3: {spot, quote1k}, v4: {spot, quote1k}, app: {status}, surfaces: [{surface, grossPct, netPct, valid, reasons}] }`
