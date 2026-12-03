// Transport-peer derivation for the daemon dispatcher (#245 part 1
// round 3 blocker 3, extracted here in round 4 so a unit test can
// reach the `requestIP === null` fallback without going through
// `StartDaemonOptions.peer` — the previous round only exercised
// the branch through the injected-peer seam, leaving the fallback
// mutant alive).
//
// The rule: derive the peer from `Server.requestIP`. Over a unix
// socket Bun returns `null`; a fabricated loopback peer would
// defeat the dispatcher's own `no-peer` branch and silently trust
// every socket writer under a `127.0.0.0/8` allowlist, so we
// return `undefined` instead. The resolver then refuses closed.

import type { AuthRequestPeer } from "@revkit/review-core";

/** The slice of Bun's `Server` this module needs — just the
 * `requestIP` lookup. Typed narrowly so a test can pass in a stub
 * without pulling the full Bun type graph. */
export interface RequestIPLookup {
  requestIP(request: Request): { address: string } | null;
}

/** Return the TCP peer for `request`, or `undefined` when the
 * transport cannot name one. Shape matches `AuthRequestPeer`.
 *
 * `requestIP` is `null` over a unix-socket listener; returning
 * `undefined` for that case is what keeps the dispatcher's
 * `no-peer` branch reachable (round-3 blocker 3). The `try` wraps
 * Bun's own `requestIP` implementation, which has been observed
 * to throw on an already-closed request. */
export function deriveTransportPeer(
  server: RequestIPLookup,
  request: Request,
): AuthRequestPeer | undefined {
  try {
    const ip = server.requestIP(request);
    if (ip !== null && typeof ip === "object" && "address" in ip) {
      return { transport: "tcp", address: ip.address };
    }
  } catch {
    // Fall through — the resolver's no-peer path is the right
    // answer when the transport cannot name a peer.
  }
  return undefined;
}
