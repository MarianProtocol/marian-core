// RobinhoodMcpClient — app-leg connector (Robinhood Trading MCP over HTTP).
//
// REALITY (verified live 2026-07-15, docs/mcp-findings.md): the endpoint answers every
// unauthenticated request with HTTP 401 + `WWW-Authenticate: Bearer resource_metadata=...`.
// OAuth is not provisioned yet, so this client is structurally complete but honestly
// disconnected: status() reports 'disconnected' with the real reason, connect() performs a
// REAL MCP `initialize` POST and surfaces the real 401 as McpAuthRequiredError. Nothing is
// fabricated — no fake quotes, no fake session, no stubbed tools (zero-mock rule).
//
// Tool names are NEVER hardcoded as requirements: discovery runs MCP `tools/list` at connect
// time (future, once a session exists) and mapDiscoveredTools() matches names/descriptions
// heuristically onto the internal mapping; config-style overrides always win; anything
// unmatched simply stays undefined.

import { config } from '../config.js'
import type { AppQuote, IMcpClient, McpToolMapping } from '../types.js'

export interface DiscoveredTool {
  name: string
  description?: string
}

const MCP_PROTOCOL_VERSION = '2025-06-18'
const FETCH_TIMEOUT_MS = 15_000
const CLIENT_INFO = { name: 'marian-core', version: '0.1.0' } as const

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Thrown by connect() when the endpoint demands OAuth (HTTP 401). Carries the real
 *  WWW-Authenticate challenge so the future OAuth flow can start from it. */
export class McpAuthRequiredError extends Error {
  readonly httpStatus: number
  readonly wwwAuthenticate: string | null
  readonly bodyExcerpt: string

  constructor(httpStatus: number, wwwAuthenticate: string | null, bodyExcerpt: string) {
    super(
      `MCP endpoint requires OAuth: HTTP ${httpStatus}` +
        (wwwAuthenticate ? `; WWW-Authenticate: ${wwwAuthenticate}` : '; no WWW-Authenticate header') +
        (bodyExcerpt ? `; body: ${bodyExcerpt}` : ''),
    )
    this.name = 'McpAuthRequiredError'
    this.httpStatus = httpStatus
    this.wwwAuthenticate = wwwAuthenticate
    this.bodyExcerpt = bodyExcerpt
  }
}

// ---------------------------------------------------------------------------
// Pure: heuristic tool-name discovery mapping
// ---------------------------------------------------------------------------

interface MatchRule {
  key: keyof McpToolMapping
  /** at least one must appear (whole-token / whole-phrase match) */
  any: readonly string[]
  /** every one must appear */
  all?: readonly string[]
  /** none may appear */
  none?: readonly string[]
}

// Keyword heuristics over tool name + description. Deliberately generic — these are NOT
// expected Robinhood tool names, and a rule that matches nothing leaves its key undefined.
const MATCH_RULES: readonly MatchRule[] = [
  { key: 'preview_order', any: ['preview', 'estimate', 'estimated', 'simulate', 'dry run'], all: ['order'] },
  { key: 'cancel_order', any: ['cancel', 'cancellation'], all: ['order'] },
  {
    key: 'place_order',
    any: ['place', 'submit', 'create', 'execute', 'send'],
    all: ['order'],
    none: ['preview', 'estimate', 'estimated', 'simulate', 'cancel', 'dry run'],
  },
  { key: 'quote', any: ['quote', 'quotes', 'price', 'prices', 'last trade'], none: ['order', 'orders'] },
  {
    key: 'positions',
    any: ['position', 'positions', 'holding', 'holdings', 'portfolio'],
    none: ['order', 'orders'],
  },
  {
    key: 'buying_power',
    any: ['buying power', 'purchasing power', 'balance', 'balances', 'cash'],
    none: ['order', 'orders'],
  },
  {
    key: 'market_hours',
    any: ['market hours', 'trading hours', 'hours', 'market open', 'market status', 'clock', 'session', 'sessions'],
    none: ['order', 'orders'],
  },
]

/** Lowercase, collapse non-alphanumerics to single spaces, pad — so keywords match whole
 *  tokens/phrases across snake_case, camelCase-ish, and prose descriptions alike. */
function normalizedText(tool: { name: string; description?: string }): string {
  const raw = `${tool.name} ${tool.description ?? ''}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
  return ` ${raw} `
}

function hasPhrase(text: string, phrase: string): boolean {
  return text.includes(` ${phrase} `)
}

function ruleMatches(text: string, rule: MatchRule): boolean {
  if (!rule.any.some((kw) => hasPhrase(text, kw))) return false
  if (rule.all && !rule.all.every((kw) => hasPhrase(text, kw))) return false
  if (rule.none && rule.none.some((kw) => hasPhrase(text, kw))) return false
  return true
}

/**
 * PURE function: map discovered MCP tools onto Marian's internal tool mapping by
 * keyword/description heuristics. First matching tool wins per internal key; keys with no
 * match stay undefined (missing entries are legitimate — never invented). `overrides` win
 * unconditionally over heuristic matches.
 */
export function mapDiscoveredTools(
  tools: Array<{ name: string; description?: string }>,
  overrides?: Partial<McpToolMapping>,
): McpToolMapping {
  const mapping: McpToolMapping = {}
  for (const rule of MATCH_RULES) {
    for (const tool of tools) {
      if (ruleMatches(normalizedText(tool), rule)) {
        mapping[rule.key] = tool.name
        break
      }
    }
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides) as Array<
      [keyof McpToolMapping, string | undefined]
    >) {
      if (typeof value === 'string' && value.length > 0) mapping[key] = value
    }
  }
  return mapping
}

// ---------------------------------------------------------------------------
// JSON-RPC over HTTP plumbing (MCP Streamable HTTP transport)
// ---------------------------------------------------------------------------

interface JsonRpcResponse {
  jsonrpc?: string
  id?: number | string | null
  result?: unknown
  error?: { code?: number; message?: string }
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text()
  } catch {
    return ''
  }
}

/** Parse a JSON-RPC response body that may arrive as application/json or as an SSE stream
 *  (`text/event-stream` with `data:` events), per the MCP Streamable HTTP transport. */
async function parseJsonRpcBody(res: Response, expectId: number): Promise<JsonRpcResponse> {
  const ctype = res.headers.get('content-type') ?? ''
  const text = await res.text()
  if (ctype.includes('text/event-stream')) {
    let last: JsonRpcResponse | null = null
    for (const chunk of text.split(/\n\n+/)) {
      const data = chunk
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .join('\n')
      if (!data) continue
      try {
        const parsed = JSON.parse(data) as JsonRpcResponse
        if (parsed.id === expectId) return parsed
        last = parsed
      } catch {
        // non-JSON SSE event (e.g. keepalive) — skip
      }
    }
    if (last) return last
    throw new Error('MCP SSE response contained no JSON-RPC message')
  }
  try {
    return JSON.parse(text) as JsonRpcResponse
  } catch {
    throw new Error(`MCP response was not JSON (content-type ${ctype || 'unset'}): ${text.slice(0, 160)}`)
  }
}

function extractTools(result: unknown): DiscoveredTool[] {
  if (typeof result !== 'object' || result === null) {
    throw new Error('tools/list returned a non-object result')
  }
  const toolsRaw = (result as { tools?: unknown }).tools
  if (!Array.isArray(toolsRaw)) throw new Error('tools/list result has no tools array')
  const out: DiscoveredTool[] = []
  for (const t of toolsRaw) {
    if (typeof t === 'object' && t !== null && typeof (t as { name?: unknown }).name === 'string') {
      const name = (t as { name: string }).name
      const desc = (t as { description?: unknown }).description
      out.push(typeof desc === 'string' ? { name, description: desc } : { name })
    }
  }
  return out
}

function extractNextCursor(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null
  const cursor = (result as { nextCursor?: unknown }).nextCursor
  return typeof cursor === 'string' && cursor.length > 0 ? cursor : null
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export type McpSessionState = 'idle' | 'connecting' | 'auth-required' | 'error' | 'connected'

export class RobinhoodMcpClient implements IMcpClient {
  readonly url: string
  private readonly overrides: Partial<McpToolMapping> | undefined
  private state: McpSessionState = 'idle'
  private detail = 'MCP OAuth not provisioned (Phase 0.1 pending); connect() not attempted'
  private sessionId: string | null = null
  private toolMapping: McpToolMapping | null = null
  private tools: DiscoveredTool[] | null = null
  private lastWwwAuthenticate: string | null = null
  private nextRpcId = 1

  constructor(mcpUrl: string, overrides?: Partial<McpToolMapping>) {
    this.url = mcpUrl
    this.overrides = overrides
  }

  /** Honest snapshot of the app leg. NEVER fabricates a price/session: until a real MCP
   *  session AND a real quote exist, priceUsdPerShare/ts are null and session is 'unknown'. */
  status(): AppQuote {
    return {
      status: this.state === 'connected' ? 'connected' : 'disconnected',
      priceUsdPerShare: null, // no quote path exists yet — never fabricated
      ts: null,
      session: 'unknown',
      detail: this.detail,
      source: 'none', // live Robinhood quotes require an authenticated session (not provisioned)
      executable: false,
    }
  }

  mapping(): McpToolMapping | null {
    return this.toolMapping
  }

  /** Raw tools/list discovery output; null until a real session has run discovery. */
  get discoveredTools(): readonly DiscoveredTool[] | null {
    return this.tools
  }

  /** The real WWW-Authenticate challenge from the last 401 (input to the future OAuth flow). */
  get authChallenge(): string | null {
    return this.lastWwwAuthenticate
  }

  get sessionState(): McpSessionState {
    return this.state
  }

  /**
   * Real MCP handshake: POST JSON-RPC `initialize`, then (once a session exists)
   * `notifications/initialized` + paginated `tools/list` discovery → mapDiscoveredTools.
   * As of 2026-07-15 the endpoint 401s every unauthenticated request, so this throws
   * McpAuthRequiredError carrying the live WWW-Authenticate content.
   */
  async connect(): Promise<void> {
    this.state = 'connecting'
    this.detail = 'connect() in flight'
    const initId = this.nextRpcId++
    let res: Response
    try {
      res = await this.post({
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        },
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.state = 'error'
      this.detail = `MCP endpoint unreachable: ${msg}`
      throw new Error(this.detail, { cause: err })
    }

    if (res.status === 401) {
      const www = res.headers.get('www-authenticate')
      const body = (await safeText(res)).slice(0, 200)
      this.state = 'auth-required'
      this.detail = 'OAuth required (401 from endpoint)'
      this.lastWwwAuthenticate = www
      throw new McpAuthRequiredError(res.status, www, body)
    }

    if (!res.ok) {
      const body = (await safeText(res)).slice(0, 160)
      this.state = 'error'
      this.detail = `MCP initialize failed: HTTP ${res.status}${body ? ` — ${body}` : ''}`
      throw new Error(this.detail)
    }

    // ---- Authenticated path (unreachable until OAuth is provisioned; kept real, not stubbed) ----
    this.sessionId = res.headers.get('mcp-session-id')
    const init = await parseJsonRpcBody(res, initId)
    if (init.error) {
      this.state = 'error'
      this.detail = `MCP initialize error ${init.error.code ?? '?'}: ${init.error.message ?? 'unknown'}`
      throw new Error(this.detail)
    }

    // Per spec the client sends notifications/initialized before using the session.
    // Response body is irrelevant (servers typically answer 202 Accepted).
    const noteRes = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' })
    await safeText(noteRes) // drain; a non-2xx here is tolerated — tools/list below is the real gate

    const tools: DiscoveredTool[] = []
    let cursor: string | null = null
    do {
      const listId = this.nextRpcId++
      const params: { cursor?: string } = {}
      if (cursor) params.cursor = cursor
      const listRes = await this.post({ jsonrpc: '2.0', id: listId, method: 'tools/list', params })
      if (!listRes.ok) {
        const body = (await safeText(listRes)).slice(0, 160)
        this.state = 'error'
        this.detail = `MCP tools/list failed: HTTP ${listRes.status}${body ? ` — ${body}` : ''}`
        throw new Error(this.detail)
      }
      const list = await parseJsonRpcBody(listRes, listId)
      if (list.error) {
        this.state = 'error'
        this.detail = `MCP tools/list error ${list.error.code ?? '?'}: ${list.error.message ?? 'unknown'}`
        throw new Error(this.detail)
      }
      tools.push(...extractTools(list.result))
      cursor = extractNextCursor(list.result)
    } while (cursor)

    this.tools = tools
    this.toolMapping = mapDiscoveredTools(tools, this.overrides)
    this.state = 'connected'
    this.detail =
      `MCP session established${this.sessionId ? ' (Mcp-Session-Id captured)' : ''}; ` +
      `${tools.length} tools discovered; no quote requested yet`
  }

  private async post(body: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
    }
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId
    return fetch(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
  }
}

export function createMcpClient(
  cfg: { mcpUrl: string } = config,
  overrides?: Partial<McpToolMapping>,
): RobinhoodMcpClient {
  return new RobinhoodMcpClient(cfg.mcpUrl, overrides)
}
