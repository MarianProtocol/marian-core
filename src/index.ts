// src/index.ts — CLI: `marian observe [--once] [--interval <ms>]` (docs/architecture.md).
// Phase 1 exposes exactly one command; anything else prints usage and exits non-zero.
import { DEFAULT_INTERVAL_MS, runObserve } from './service/observe.js'

function usage(exitCode: number): never {
  console.error(
    `Usage: marian observe [--once] [--interval <ms>]   (default interval ${DEFAULT_INTERVAL_MS}ms)`,
  )
  process.exit(exitCode)
}

const argv = process.argv.slice(2)
const cmd = argv[0]
if (cmd === '-h' || cmd === '--help') usage(0)
if (cmd !== 'observe') usage(2)

let once = false
let intervalMs = DEFAULT_INTERVAL_MS
for (let i = 1; i < argv.length; i++) {
  const arg = argv[i]
  if (arg === '--once') {
    once = true
  } else if (arg === '--interval') {
    const raw = argv[++i]
    const ms = raw === undefined ? Number.NaN : Number(raw)
    // Floor 1000ms (politeness to the keyed RPC — no sub-second polling storm) and a sane
    // ceiling of 1h; 0 and setTimeout-overflow values (>2^31-1) are rejected, not clamped.
    if (!Number.isInteger(ms) || ms < 1000 || ms > 3_600_000) {
      console.error('[marian] --interval must be an integer between 1000 and 3600000 (ms)')
      usage(2)
    }
    intervalMs = ms
  } else {
    usage(2)
  }
}

// SIGINT: finish the in-flight tick, then let runObserve return and the process exit
// cleanly. A second Ctrl-C force-exits with the conventional 130.
const controller = new AbortController()
let sigints = 0
process.on('SIGINT', () => {
  sigints += 1
  if (sigints > 1) process.exit(130)
  console.error('[marian] SIGINT — finishing current tick, then exiting (Ctrl-C again to force)')
  controller.abort()
})

try {
  await runObserve({ once, intervalMs, signal: controller.signal })
} catch (err) {
  console.error(`[marian] fatal: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
