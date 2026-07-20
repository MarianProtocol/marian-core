// src/connectors/rpc.ts — the ONE viem PublicClient factory, shared by every connector.
// Review finding #5: chain.ts and uniswap.ts previously built two divergent clients — chain.ts
// was chained (defineChain 4663) + batched; uniswap.ts's was bare (no chain, un-batched), so its
// reads never coalesced and it could not assert the chain id. This consolidates both onto one
// definition: chain 4663 via defineChain + a batched HTTP transport, so the several logical reads
// of one snapshot/quote travel as a single JSON-RPC request (polite to the keyed RPC).
//
// READ-ONLY by construction (Phase 1 invariant 6, docs/architecture.md): a PublicClient only —
// never a wallet/account client. config.ts never loads the private key; nothing here creates a
// signer or an order path.
import { createPublicClient, defineChain, http } from 'viem'
import { config, type Config } from '../config.js'

/** viem Chain descriptor for Robinhood Chain (id from config, currently 4663). */
export function robinhoodChain(cfg: Config = config) {
  return defineChain({
    id: cfg.chainId, // 4663
    name: 'Robinhood Chain',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
  })
}

/**
 * The single shared read-only client. `batch: true` lets viem coalesce the concurrent
 * eth_calls of one snapshot()/quote() into one batched JSON-RPC HTTP request.
 */
export function makePublicClient(cfg: Config = config) {
  return createPublicClient({
    chain: robinhoodChain(cfg),
    transport: http(cfg.rpcUrl, { batch: true }),
  })
}

/** Concrete client type — connectors type their fields as this so they stay in lock-step. */
export type MarianPublicClient = ReturnType<typeof makePublicClient>
