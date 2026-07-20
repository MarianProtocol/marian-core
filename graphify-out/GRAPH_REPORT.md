# Graph Report - marian-core  (2026-07-20)

## Corpus Check
- 69 files · ~33,895 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 358 nodes · 602 edges · 21 communities
- Extraction: 100% EXTRACTED · 0% INFERRED · 0% AMBIGUOUS
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `8c27911b`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- package.json
- mcp.ts
- observe.ts
- types.ts
- uniswap.ts
- chain.ts
- compilerOptions
- measure.mjs
- verify.mjs
- Decisions & dead-ends
- config.ts
- Robinhood Chain — live verification findings
- verify.mjs
- v4check.mjs
- v4quotes.mjs
- IChainClient
- Architecture — cross-team contract (frozen; changes require a decisions.md entry)
- Robinhood Trading MCP — findings
- revert.mjs
- Verification ledger
- Marian

## God Nodes (most connected - your core abstractions)
1. `ReferenceAppLegClient` - 18 edges
2. `Decisions & dead-ends` - 17 edges
3. `Config` - 16 edges
4. `runObserve()` - 14 edges
5. `RobinhoodMcpClient` - 11 edges
6. `IMcpClient` - 11 edges
7. `compilerOptions` - 11 edges
8. `PoolQuote` - 10 edges
9. `computeAllSurfaces()` - 9 edges
10. `Robinhood Chain — live verification findings` - 9 edges

## Surprising Connections (you probably didn't know these)
- `RobinhoodChainClient` --references--> `Config`  [EXTRACTED]
  src/connectors/chain.ts → src/config.ts
- `runObserve()` --calls--> `createAppLegClient()`  [EXTRACTED]
  src/service/observe.ts → src/connectors/app-leg.ts
- `RobinhoodChainClient` --references--> `MarianPublicClient`  [EXTRACTED]
  src/connectors/chain.ts → src/connectors/rpc.ts
- `RobinhoodChainClient` --implements--> `IChainClient`  [EXTRACTED]
  src/connectors/chain.ts → src/types.ts
- `MatchRule` --references--> `McpToolMapping`  [EXTRACTED]
  src/connectors/mcp.ts → src/types.ts

## Import Cycles
- None detected.

## Communities (21 total, 0 thin omitted)

### Community 0 - "package.json"
Cohesion: 0.07
Nodes (27): dependencies, viem, yaml, description, devDependencies, tsx, @types/node, typescript (+19 more)

### Community 1 - "mcp.ts"
Cohesion: 0.11
Nodes (17): CLIENT_INFO, DiscoveredTool, extractNextCursor(), extractTools(), hasPhrase(), JsonRpcResponse, mapDiscoveredTools(), MATCH_RULES (+9 more)

### Community 2 - "observe.ts"
Cohesion: 0.10
Nodes (26): createChainClient(), createV3Quoter(), createV4Quoter(), argv, controller, AppLeg, backoffMs(), errorLedgerLine() (+18 more)

### Community 3 - "types.ts"
Cohesion: 0.12
Nodes (26): buyImpactPctInclFee(), chainPricePerShare(), computeSurface(), feeExclusiveImpactPct(), grossSpreadPct(), netSpreadPct(), poolSpotUsdgPerToken(), sellImpactPctInclFee() (+18 more)

### Community 4 - "uniswap.ts"
Cohesion: 0.13
Nodes (19): makePublicClient(), MarianPublicClient, robinhoodChain(), buildSellSim(), buildSim(), classifySimError(), errText(), IUniswapQuoter (+11 more)

### Community 5 - "chain.ts"
Cohesion: 0.15
Nodes (13): feedAbi, feedCache, feedNegCache, RddEntry, resolveFeedAddress(), RobinhoodChainClient, tokenAbi, warnedOnce (+5 more)

### Community 6 - "compilerOptions"
Cohesion: 0.12
Nodes (16): ES2022, node, src/**/*.ts, tests/**/*.ts, compilerOptions, exactOptionalPropertyTypes, lib, module (+8 more)

### Community 7 - "measure.mjs"
Cohesion: 0.13
Nodes (15): AMOUNTS, client, erc20Abi, FACTORY, factoryAbi, FEES, out, paced() (+7 more)

### Community 8 - "verify.mjs"
Cohesion: 0.14
Nodes (14): client, erc20Abi, factoryAbi, poolAbi, quoterV2Abi, rc(), sleep(), stateViewAbi (+6 more)

### Community 9 - "Decisions & dead-ends"
Cohesion: 0.11
Nodes (17): 2026-07-15 — Eligibility facts (fresh RHJ fetch, critic-confirmed), 2026-07-15 — Engine-math constants locked by live verification, 2026-07-15 — New finding: intra-chain v3↔v4 arb surface (NVDA only), 2026-07-15 — Open items tracked, 2026-07-15 — Phase 0.3: asset = NVDA; venue = Uniswap v4 primary, v3 secondary, 2026-07-15 — Phase 1 shipped: live-read pipeline green end-to-end, 2026-07-15 — Phase 1 stack: standalone TypeScript service (Hummingbot fork rejected), 2026-07-15 — Project naming: Marian, not Maiden (+9 more)

### Community 10 - "config.ts"
Cohesion: 0.16
Nodes (12): appLegMode, assets, assetsPath, AssetsYaml, caps, CapSchedule, capsPath, env() (+4 more)

### Community 11 - "Robinhood Chain — live verification findings"
Cohesion: 0.20
Nodes (9): Chain identity & liveness, Contracts (all verified: code on-chain AND address matches docs.robinhood.com/chain/contracts), Endpoint status probes, Liquidity survey & asset selection (Phase 0.3) — measured, not assumed, Multiplier (ERC-8056 "Scaled UI Amount Extension") — the engine-math-critical bit, Oracles (Chainlink), Robinhood Chain — live verification findings, Uniswap on Robinhood Chain (v2/v3/v4/UniswapX live since 2026-07-02) (+1 more)

### Community 12 - "verify.mjs"
Cohesion: 0.22
Nodes (8): ADDR, padded, rpc(), SEL_BALANCEOF, SEL_DECIMALS, SEL_SYMBOL, SEL_UIMULT, sleep()

### Community 13 - "v4check.mjs"
Cohesion: 0.20
Nodes (8): client, POOLMANAGER, results, STATEVIEW, svAbi, TIERS, TOKENS, USDG

### Community 14 - "v4quotes.mjs"
Cohesion: 0.20
Nodes (8): AMOUNTS, client, out, POOLS, quoterAbi, TOKENS, USDG, V4QUOTER

### Community 15 - "IChainClient"
Cohesion: 0.11
Nodes (15): Config, createAppLegClient(), createMcpClient(), parseYahooChart(), ReferenceAppLegClient, ReferenceModeError, ReferenceQuote, SurfaceInputs (+7 more)

### Community 16 - "Architecture — cross-team contract (frozen; changes require a decisions.md entry)"
Cohesion: 0.29
Nodes (6): Architecture — cross-team contract (frozen; changes require a decisions.md entry), Frozen interfaces, Invariants (engine math), Ledger format (JSONL, one line per poll), Module map & ownership, Stack decision (2026-07-15, Phase 1)

### Community 17 - "Robinhood Trading MCP — findings"
Cohesion: 0.33
Nodes (5): Coverage as of 2026-07-15 (support-article fetches, critic-confirmed), Endpoint, Hard rules for the client (from the build plan, unchanged), Robinhood Trading MCP — findings, To capture at OAuth time (Phase 0.1 checklist)

### Community 18 - "revert.mjs"
Cohesion: 0.40
Nodes (3): abi, cases, client

### Community 19 - "Verification ledger"
Cohesion: 0.40
Nodes (4): 2026-07-15 (later) — Tier A closures, 2026-07-15 — Phase 0 live verification (orchestrated, 4 verifiers + 4 adversarial critics, all "sound"), Outstanding (blocked / human), Verification ledger

### Community 20 - "Marian"
Cohesion: 0.40
Nodes (4): Eligibility, Layout, Marian, Status: pre-alpha — Phase 2 (observe engine + honest app leg)

## Knowledge Gaps
- **149 isolated node(s):** `ADDR`, `SEL_SYMBOL`, `SEL_DECIMALS`, `SEL_BALANCEOF`, `SEL_UIMULT` (+144 more)
  These have ≤1 connection - possible missing edges or undocumented components.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `Config` connect `IChainClient` to `mcp.ts`, `observe.ts`, `uniswap.ts`, `chain.ts`, `config.ts`?**
  _High betweenness centrality (0.036) - this node is a cross-community bridge._
- **Why does `ReferenceAppLegClient` connect `IChainClient` to `mcp.ts`?**
  _High betweenness centrality (0.031) - this node is a cross-community bridge._
- **Why does `IMcpClient` connect `IChainClient` to `mcp.ts`, `observe.ts`, `types.ts`?**
  _High betweenness centrality (0.025) - this node is a cross-community bridge._
- **What connects `ADDR`, `SEL_SYMBOL`, `SEL_DECIMALS` to the rest of the system?**
  _149 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `package.json` be split into smaller, more focused modules?**
  _Cohesion score 0.07142857142857142 - nodes in this community are weakly interconnected._
- **Should `mcp.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.10582010582010581 - nodes in this community are weakly interconnected._
- **Should `observe.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.0962566844919786 - nodes in this community are weakly interconnected._