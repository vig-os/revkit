// `normaliseBasePath` strict validation (#245 part 1 round 4 NIT 1).
//
// The CLI's `normaliseBuildBaseArg` is the primary validator (an
// operator's typo surfaces there first). This runtime path exists
// for drifted writes of `REVKIT_BASE_PATH` and defends against the
// same classes the CLI does: protocol-relative `//host`, `..` /
// `.` / empty segments, NUL / control characters, and anything
// outside the narrow charset. A unit test here pins each class.

import { describe, expect, test } from "bun:test";
import { normaliseBasePath } from "./consumer-root.ts";

describe("normaliseBasePath — canonical shape", () => {
  test("empty / root collapses to ''", () => {
    expect(normaliseBasePath("")).toBe("");
    expect(normaliseBasePath("/")).toBe("");
    expect(normaliseBasePath("  /  ")).toBe("");
  });

  test("safe values keep their shape and lose trailing slashes", () => {
    expect(normaliseBasePath("/review")).toBe("/review");
    expect(normaliseBasePath("/review/")).toBe("/review");
    expect(normaliseBasePath("/review///")).toBe("/review");
    expect(normaliseBasePath("/Review-1_v.2~stable")).toBe("/Review-1_v.2~stable");
    expect(normaliseBasePath("/a/b/c")).toBe("/a/b/c");
  });
});

describe("normaliseBasePath — strict refusal (#245 round 4 NIT 1)", () => {
  type Case = { raw: string; needle: string };
  const cases: readonly Case[] = [
    // Not a slash prefix.
    { raw: "review", needle: "must start with '/'" },
    // Protocol-relative.
    { raw: "//host", needle: "must not start with '//'" },
    { raw: "//host/path", needle: "must not start with '//'" },
    // Dot segments.
    { raw: "/review/..", needle: "'.' or '..'" },
    { raw: "/./x", needle: "'.' or '..'" },
    { raw: "/x/../y", needle: "'.' or '..'" },
    // Empty segment inside the path (not just trailing slashes).
    { raw: "/a//b", needle: "empty segment" },
    // NUL / control characters.
    { raw: "/review\u0000", needle: "disallowed character" },
    { raw: "/review\u001f", needle: "disallowed character" },
    { raw: "/review\u007f", needle: "disallowed character" },
    // Characters outside the narrow charset.
    { raw: "/review!", needle: "disallowed character" },
    { raw: "/review:1", needle: "disallowed character" },
    { raw: "/review@host", needle: "disallowed character" },
    { raw: "/rev iew", needle: "disallowed character" },
    { raw: "/review?q", needle: "disallowed character" },
    { raw: "/review#frag", needle: "disallowed character" },
    { raw: "/review%20x", needle: "disallowed character" },
    { raw: "/café", needle: "disallowed character" },
  ];
  for (const { raw, needle } of cases) {
    test(`refuses ${JSON.stringify(raw)} (${needle})`, () => {
      let error: Error | null = null;
      try {
        normaliseBasePath(raw);
      } catch (e) {
        error = e as Error;
      }
      expect(error).not.toBeNull();
      expect(error?.message, `expected ${JSON.stringify(needle)} in refusal for ${JSON.stringify(raw)}`)
        .toContain(needle);
    });
  }
});
