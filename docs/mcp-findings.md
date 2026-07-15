# Robinhood Trading MCP — findings

**Status: BLOCKED on OAuth (expected; owner completes near testing time).** The app leg runs observe-only until then. This file captures what is verifiable without an authenticated session; the live `tools/list` schema dump lands here the day OAuth completes.

## Endpoint
- `https://agent.robinhood.com/mcp/trading` (HTTP transport) — confirmed verbatim in Robinhood's support articles, fetched 2026-07-15. Registration: `claude mcp add robinhood-trading --transport http https://agent.robinhood.com/mcp/trading`.
- **Live probe 2026-07-15** (unauthenticated `initialize`, no auth attempted): HTTP 401 `authentication required`, `WWW-Authenticate: Bearer resource_metadata="https://agent.robinhood.com/.well-known/oauth-protected-resource/mcp/trading"`, `Mcp-Session-Id` exposed via CORS, envoy route `trading-mcp.agent-gateway.svc.cluster.local`. The endpoint exists and speaks MCP-over-HTTP with OAuth.
- ⚠️ **Scope caveat (critic finding):** the protected-resource metadata advertises `scopes_supported=["internal"]` and names the resource itself as the authorization server — the OAuth flow may be gated to Robinhood's own clients. Verify at OAuth time that a public client can actually authorize; if not, the documented client-registration path (`claude mcp add ...`) is the fallback evidence to capture.

## Coverage as of 2026-07-15 (support-article fetches, critic-confirmed)
- Orders: **long equities + options only**; "more assets soon". **Crypto is NOT tradable via agents** (appears only in watchlist tools) — the §2 convergence trigger has not fired.
- Onboarding: desktop-only (mobile users must move the URL to a desktop browser); agent trades confined to the dedicated Agentic account; up to 10 self-directed accounts including it; primary account in good standing required.

## Hard rules for the client (from the build plan, unchanged)
- **Never hardcode tool names.** `RobinhoodMcpClient` discovers tools via MCP `tools/list` at connect time and maps them onto the internal interface (`quote`, `preview_order`, `place_order`, `cancel_order`, `positions`, `buying_power`, `market_hours`) by name/description matching, with a config-overridable mapping.
- The MCP session is client-held — Marian's long-running orchestrator holds it; on session loss with exposure: cancel surviving-venue orders, freeze both legs, human re-arm (rule 9).

## To capture at OAuth time (Phase 0.1 checklist)
- [ ] Full `tools/list` schema dump + one sample request/response per tool used
- [ ] Real-time vs delayed quotes
- [ ] Supported order types (limit vs market-only)
- [ ] Extended/overnight session access for agent orders, per symbol
- [ ] PDT treatment of the Agentic Account → encode as engine frequency constraint
- [ ] ToS posture on automated/high-frequency strategies
- [ ] OAuth session lifetime + refresh behavior → re-auth alerting design
- [ ] Asset coverage on the day (equities / options / crypto status)
