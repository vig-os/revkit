// `deriveTransportPeer` — the daemon's transport-peer derivation
// extracted for unit testing (#245 part 1 round 4 NIT 4). The
// round-3 suite only exercised the `null` branch through a
// `StartDaemonOptions.peer` override, which left the mutant on
// the `ip !== null` guard alive. Driving the derivation through a
// stubbed `Server.requestIP` reaches the fallback directly — no
// override, no injected peer function.

import { describe, expect, test } from "bun:test";
import { deriveTransportPeer, type RequestIPLookup } from "../../src/serve/transport-peer.ts";

function stubServer(
  impl: (request: Request) => { address: string } | null,
): RequestIPLookup {
  return { requestIP: impl };
}

function throwingServer(error: Error): RequestIPLookup {
  return {
    requestIP: () => {
      throw error;
    },
  };
}

describe("deriveTransportPeer", () => {
  const req = new Request("http://review.example.com/api/threads");

  test("returns the tcp peer when requestIP reports an address", () => {
    const server = stubServer(() => ({ address: "127.0.0.1" }));
    expect(deriveTransportPeer(server, req)).toEqual({
      transport: "tcp",
      address: "127.0.0.1",
    });
  });

  test("passes the peer address through verbatim (IPv6, etc.)", () => {
    const server = stubServer(() => ({ address: "::1" }));
    expect(deriveTransportPeer(server, req)).toEqual({
      transport: "tcp",
      address: "::1",
    });
  });

  // The round-4 NIT: a test that reaches the `requestIP === null`
  // fallback WITHOUT injecting `options.peer`. A unix-socket
  // listener is how Bun produces this value in production.
  test("null requestIP → undefined (unix-socket shape, round-4 mutant)", () => {
    const server = stubServer(() => null);
    expect(deriveTransportPeer(server, req)).toBeUndefined();
  });

  test("unexpected non-object requestIP → undefined (defensive — the shape contract is address-object or null)", () => {
    // Round-3 blocker 3: a `typeof ip !== "object"` return from a
    // future Bun revision must not fabricate a peer.
    const server = { requestIP: () => "127.0.0.1" } as unknown as RequestIPLookup;
    expect(deriveTransportPeer(server, req)).toBeUndefined();
  });

  test("requestIP that throws → undefined (an already-closed request)", () => {
    const server = throwingServer(new Error("request closed"));
    expect(deriveTransportPeer(server, req)).toBeUndefined();
  });
});
