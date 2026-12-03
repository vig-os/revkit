// Consumer-root plumbing (M5 part 2, DESIGN-0002 §5, issue #57).
//
// When `revkit build` renders a CONSUMER repo through the packaged
// site, it exports `REVKIT_CONSUMER_ROOT=<absolute-consumer-repo-path>`
// into the astro/vite process. The site's `astro.config.mjs`,
// `content.config.ts`, and its `repoDocsLoader` / `plotsLoader` / vocab
// loader all read this file to decide whether they run in "own-repo"
// mode (revkit dogfooding itself) or "consumer" mode (rendering someone
// else's `docs/`, `vocab/`, `plots/` through the packaged pipeline).
//
// The rule: **when the env var is absent, every consumer-mode branch
// evaluates to the same value the current code produces today.** This
// keeps revkit's own build byte-for-byte the same (the "own build
// unchanged" acceptance for issue #57).
//
// Kept in one file so the flag is read once, and so tests can
// stub it via env instead of monkey-patching every module.

/** Read `REVKIT_CONSUMER_ROOT` from the process env. Trimmed. Returns
 * `null` when unset or blank — so consumer-mode branches can be
 * expressed as a falsy check. Absolute path is REQUIRED; a
 * relative value is rejected. */
export function readConsumerRoot(): string | null {
  const raw = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    ?.REVKIT_CONSUMER_ROOT;
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!trimmed.startsWith("/")) {
    throw new Error(
      `REVKIT_CONSUMER_ROOT must be an absolute path (got '${trimmed}'). Set it via 'revkit build' or unset it.`,
    );
  }
  return trimmed;
}

/** Env var name — kept in one place so a rename shows up in every
 * caller as a compile error. */
export const CONSUMER_ROOT_ENV = "REVKIT_CONSUMER_ROOT" as const;

/** Cache-dir env vars (set by `revkit build` so astro/vite write
 * caches under `<consumer>/.revkit/cache/…` and NEVER inside the
 * packaged site — the nix store is read-only). */
export const ASTRO_CACHE_DIR_ENV = "REVKIT_ASTRO_CACHE_DIR" as const;
export const VITE_CACHE_DIR_ENV = "REVKIT_VITE_CACHE_DIR" as const;

/** Base-path env var (#245 part 1 round 3). Set by `revkit build
 * --base <path>` so Astro emits prefixed asset and page URLs at
 * build time. The daemon serves the built pages under the matching
 * guard policy's `basePath` but never rewrites bodies — the base
 * path is a BUILD-TIME + RUNTIME property (ADR-0026 §"Plain Linux
 * host / VM" sub-path deployment), not a response rewrite.
 *
 * Shape: `/` (or empty) is the root deployment (the default; the
 * local daemon never sets this). Otherwise a leading slash + no
 * trailing slash, e.g. `/review`. Trailing slashes are stripped by
 * `normaliseBasePath` so `/review/` and `/review` collapse to one
 * canonical form, matching `createPublicOriginGuardPolicy`'s own
 * `basePath` derivation. */
export const BASE_PATH_ENV = "REVKIT_BASE_PATH" as const;

/** Read `REVKIT_BASE_PATH` from the process env and canonicalise it.
 * Returns `""` for unset / blank / `/` — the root deployment. A
 * leading slash is required; a trailing slash is stripped; a value
 * that is neither empty nor starts with `/` is rejected with a
 * clear error (the build fails loudly rather than ship with a
 * subtly wrong base).
 *
 * The companion `baseMetaContent` renders the value with the
 * TRAILING slash the browser's `URL` constructor wants when
 * resolving a `path` that starts with `/` against it — see
 * `packages/cli/src/rail/url.ts`. */
export function readBasePath(): string {
  const raw = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    ?.REVKIT_BASE_PATH;
  if (raw === undefined || raw === null) return "";
  return normaliseBasePath(raw);
}

/** Characters a `REVKIT_BASE_PATH` value may contain — the same
 * narrow set `revkit build --base` accepts (see
 * `packages/cli/src/build/cli.ts::BASE_ALLOWED_CODES`). Duplicated
 * here because this file ships to the browser via the astro
 * config and may not import from the CLI package; a unit test
 * (`normalise-base-path.test.ts`) pins the two sets equal. */
const BASE_ALLOWED_CODES: ReadonlySet<number> = (() => {
  const out = new Set<number>();
  for (let c = 0x30; c <= 0x39; c++) out.add(c);
  for (let c = 0x41; c <= 0x5a; c++) out.add(c);
  for (let c = 0x61; c <= 0x7a; c++) out.add(c);
  for (const ch of "-._~/") out.add(ch.charCodeAt(0));
  return out;
})();

/** Canonicalise a user-supplied base path. Shared with
 * `revkit build --base` so the CLI and the astro config agree on
 * one shape. Exported from the site lib because it has no node:*
 * dependency and both consumers can import it.
 *
 * The CLI's `normaliseBuildBaseArg` is the primary validator (the
 * operator sees its message first). This runtime path exists for
 * drifted env writes and defends against the same classes: a
 * protocol-relative `//host`, `..` / `.` / empty segments, NUL /
 * control characters, and any character outside the narrow
 * allowlist. #245 part 1 round 4 NIT 1. */
export function normaliseBasePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === "/") return "";
  if (!trimmed.startsWith("/")) {
    throw new Error(
      `REVKIT_BASE_PATH must start with '/' (got ${JSON.stringify(raw)}). Example: '/review'.`,
    );
  }
  if (trimmed.startsWith("//")) {
    throw new Error(
      `REVKIT_BASE_PATH must not start with '//' (protocol-relative) (got ${JSON.stringify(raw)}). Example: '/review'.`,
    );
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (!BASE_ALLOWED_CODES.has(code)) {
      throw new Error(
        `REVKIT_BASE_PATH contains a disallowed character ${JSON.stringify(String.fromCharCode(code))} at offset ${i} (got ${JSON.stringify(raw)}).`,
      );
    }
  }
  // Strip trailing slashes without a regex (CodeQL flags
  // `/\/+$/u` on operator-controlled input as polynomial even when
  // anchored). A plain-loop trim is linear in the trailing-slash
  // run length and keeps the scanner's SARIF clean. The CLI's
  // `normaliseBuildBaseArg` already uses this shape.
  let out = trimmed;
  while (out.endsWith("/")) out = out.slice(0, -1);
  // Reject `..`, `.`, and empty segments — the same closure the
  // CLI applies.
  const segments = out.split("/");
  for (let i = 1; i < segments.length; i++) {
    const segment = segments[i];
    if (segment === undefined || segment === "") {
      throw new Error(
        `REVKIT_BASE_PATH must not contain an empty segment (got ${JSON.stringify(raw)}).`,
      );
    }
    if (segment === "." || segment === "..") {
      throw new Error(
        `REVKIT_BASE_PATH must not contain '.' or '..' segments (got ${JSON.stringify(raw)}).`,
      );
    }
  }
  return out;
}

/** The value to stamp into `<meta name="revkit-base" content="…">`
 * at build time. Normalised to ALWAYS end in a slash so the rail's
 * runtime resolver treats it as a directory prefix:
 *   - root deployment → `/`
 *   - sub-path `/review` → `/review/`
 *
 * The rail's `revkitUrl(path)` helper resolves `path` (which starts
 * with `/`) against this value, so a trailing slash is required to
 * keep the prefix intact. */
export function baseMetaContent(basePath: string): string {
  if (basePath.length === 0) return "/";
  return basePath.endsWith("/") ? basePath : `${basePath}/`;
}

/** `<meta name="…">` the layout stamps at build time. The rail reads
 * it at runtime (`packages/cli/src/rail/url.ts`); re-exported from
 * one place so a rename shows up as a compile error on every reader
 * that imports this constant. */
export const BASE_META_NAME = "revkit-base" as const;
