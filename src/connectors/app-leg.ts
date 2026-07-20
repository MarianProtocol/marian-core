// src/connectors/app-leg.ts — app-leg factory. Selects the connector by config.appLegMode
// (docs/decisions.md 2026-07-20). Both branches satisfy IMcpClient and both are honest:
//   - 'reference' → ReferenceAppLegClient: real public equity price, orders hard-disabled,
//     never executable (interim, while Robinhood MCP OAuth is pending).
//   - 'live'      → RobinhoodMcpClient: the real Robinhood Trading MCP (real OAuth).
//
// Nothing else in the codebase should decide the mode — construct the app leg through here so
// the reference/live switch lives in exactly one place.
import { config, type Config } from '../config.js'
import type { IMcpClient } from '../types.js'
import { createMcpClient } from './mcp.js'
import { ReferenceAppLegClient } from './reference-app.js'

export function createAppLegClient(cfg: Config = config): IMcpClient {
  if (cfg.appLegMode === 'reference') return new ReferenceAppLegClient(cfg)
  return createMcpClient(cfg)
}
