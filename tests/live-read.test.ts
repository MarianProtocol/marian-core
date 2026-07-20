// LIVE integration — REAL reads against Robinhood Chain (id 4663) via the keyed RPC in
// config.rpcUrl. ZERO MOCKS by definition (docs/architecture.md module map): no fixtures,
// no stubs — if the chain is unreachable these tests fail, and that is the correct signal.
// NOTE: end-to-end this file may take ~30s (sequential live RPC reads, politely paced).
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { config } from '../src/config.js'
import { createChainClient } from '../src/connectors/chain.js'
import { createV4Quoter } from '../src/connectors/uniswap.js'
import { runObserve } from '../src/service/observe.js'
import type { LedgerLine } from '../src/types.js'

const LIVE_TIMEOUT_MS = 60_000

// One client, reused — tests in a file run sequentially, so RPC calls stay polite.
const chain = createChainClient()

describe('live read (Robinhood Chain via keyed RPC — may take ~30s)', () => {
  it(
    'assertChainId() resolves against the live RPC (expects chain id 4663)',
    { timeout: LIVE_TIMEOUT_MS },
    async () => {
      expect(config.chainId).toBe(4663)
      await expect(chain.assertChainId()).resolves.toBeUndefined()
    },
  )

  it(
    'snapshot() returns live, sane chain state (oracle > 0, multiplier > 0, block > 10M)',
    { timeout: LIVE_TIMEOUT_MS },
    async () => {
      const snap = await chain.snapshot()
      expect(snap.oracle.priceUsdPerShare).toBeGreaterThan(0)
      expect(snap.multiplier.value).toBeGreaterThan(0)
      expect(snap.block).toBeGreaterThan(10_000_000)
      expect(snap.blockTs).toBeGreaterThan(1_700_000_000) // post-2023 unix seconds
    },
  )

  it(
    'v4 quote(5) returns a live spot in (50, 5000) USDG per token',
    { timeout: LIVE_TIMEOUT_MS },
    async () => {
      const q = await createV4Quoter().quote(5)
      expect(q.venue).toBe('uniswap-v4')
      expect(q.spotUsdgPerRawToken).toBeGreaterThan(50)
      expect(q.spotUsdgPerRawToken).toBeLessThan(5000)
      expect(q.block).toBeGreaterThan(10_000_000)
    },
  )

  it(
    'runObserve({once:true}) writes one schema-shaped LedgerLine to a temp ledger dir',
    { timeout: 90_000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'marian-live-'))
      try {
        await runObserve({ once: true, outDir: dir })

        const files = readdirSync(dir).filter((f) => /^signals-\d{8}\.jsonl$/.test(f))
        expect(files).toHaveLength(1)
        const rows = readFileSync(join(dir, files[0]!), 'utf8').trim().split('\n')
        expect(rows).toHaveLength(1)

        const line = JSON.parse(rows[0]!) as LedgerLine
        expect(line.ts).toBeGreaterThan(1_700_000_000_000) // unix ms
        expect(line.block).toBeGreaterThan(10_000_000)
        expect(line.oracle.price).toBeGreaterThan(0)
        expect(typeof line.oracle.ageS).toBe('number')
        expect(typeof line.oracle.paused).toBe('boolean')
        expect(line.multiplier).toBeGreaterThan(0)
        expect(line.v3?.spot).toBeGreaterThan(0)
        expect(line.v4?.spot).toBeGreaterThan(0)
        expect(line.quote_ccy).toBe('USDG')

        // ---- #3/#6: per-venue simError + top-level gasUsd persisted (not dropped) ----
        expect(line.v3).toHaveProperty('simError') // null OR a classified string, never absent
        expect(line.v4).toHaveProperty('simError')
        expect(typeof line.gasUsd).toBe('number') // round-trip gas used in the v3↔v4 net
        expect(line.gasUsd!).toBeGreaterThan(0)

        // ---- reference app leg: a REAL, NON-EXECUTABLE NVDA price (docs/decisions.md 2026-07-20) ----
        expect(line.app.source).toBe('reference-feed') // NOT robinhood-mcp — provenance in the ledger
        expect(line.app.executable).toBe(false) // reference is never tradable, no exceptions
        expect(line.app.status).toBe('connected') // reference feed reachable → connected + priced
        expect(line.app.price).not.toBeNull()
        expect(line.app.price!).toBeGreaterThan(50) // a real NVDA-scale share price
        expect(line.app.price!).toBeLessThan(5000)

        expect(line.surfaces.map((s) => s.surface)).toEqual(['app-v4', 'app-v3', 'v3-v4'])
        for (const s of line.surfaces) {
          expect(typeof s.valid).toBe('boolean')
          expect(Array.isArray(s.reasons)).toBe(true)
        }
        const [appV4, appV3, v3v4] = line.surfaces
        // App surfaces: REAL gross numbers from the reference price, but forced non-executable —
        // never valid/green while the price carries executable:false.
        for (const s of [appV4!, appV3!]) {
          expect(s.valid).toBe(false)
          expect(s.reasons).toContain('app-reference-nonexecutable')
          expect(typeof s.grossPct).toBe('number') // computed from the real reference price
        }
        // v3-v4: both legs live, so gross is always a number.
        expect(typeof v3v4!.grossPct).toBe('number')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})
