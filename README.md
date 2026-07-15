# Marian

**Access to the spread.** Marian is a self-hosted, non-custodial, open-source engine that watches — and where you're eligible, trades — the price gap between the Robinhood app (via Robinhood's official Trading MCP / Agentic Account) and Robinhood Chain (Arbitrum Orbit L2, chain ID 4663).

> Robinhood Chain trades 24/7. The app follows market sessions. Prices decouple — deepest on weekends and holidays. Marian lets anyone see that gap live, and capture it where available.

## Status: pre-alpha — Phase 1 complete (live-read pipeline)

`npm run observe` streams the live NVDA spread surfaces (app↔v4, app↔v3, v3↔v4) against Robinhood Chain mainnet — real oracle, real pools, real multiplier, JSONL signal ledger. The app leg reports honestly `disconnected` until the Robinhood MCP OAuth exists. Zero order paths in this codebase yet; the wallet private key is never loaded.

Marian is **live-first with zero mocks**: every client speaks only to its live venue, and real order placement stays locked behind per-leg eligibility gates, live verification, and a drilled risk-control stack with hard caps. Until a leg's gate opens it runs **observe-only** on real data.

- `docs/chain-findings.md` — live verification evidence for Robinhood Chain
- `docs/mcp-findings.md` — Robinhood Trading MCP discovery (pending OAuth)
- `docs/decisions.md` — every assumption, dead-end, and decision, with sources
- `config/cap_schedule.yaml` — human-owned risk limits; agents encode them, never alter them

## Layout

```
connectors/   # RobinhoodMcpClient · RobinhoodChainClient · UniswapApiClient (live-only)
strategies/   # cross-venue spread strategy (observe-only until gates open)
services/     # orchestration; holds the long-lived MCP session
config/       # assets.yaml (address-keyed), cap_schedule.yaml, env samples
docs/         # findings, architecture, decisions, verification receipts
tests/        # live-read integration tests + pure-function math tests
```

## Eligibility

Stock Tokens and Agentic Trading are Robinhood products subject to Robinhood's own eligibility rules, which vary by jurisdiction — see the [authoritative list](https://docs.robinhood.com/rhj). Marian gates each leg accordingly and never helps anyone around a restriction. Not investment advice. Non-custodial: your keys, your accounts, your risk.
