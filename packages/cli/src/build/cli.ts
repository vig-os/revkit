// CLI glue for `revkit build` (M5 part 2, issue #57, DESIGN-0002 §5).
//
// Renders the consumer's `docs/` tree with the packaged site, writing
// HTML to `<consumer>/.revkit/dist/`. Runs `revkit check` first
// (authoring guards) and `revkit check-dist` after (ADR-0012 output
// gate) so the output is fit for `revkit serve`.

import { existsSync } from "node:fs";
import { relative as relativePath, resolve as resolvePath } from "node:path";
import { checkDistDirectory } from "../check-dist.ts";
import { runCheck, toCheckFiles } from "../check.ts";
import { formatDiagnostic } from "../diagnostics.ts";
import { walkForCheckables } from "../file-discovery.ts";
import { findRepoRootByPackageJson } from "../repo-root.ts";
import { defaultConsumerDist, runPackagedBuild } from "./packaged.ts";

/** Characters a sub-path `--base` value may contain, as a set of
 * code points (not a regex, to keep CodeQL's ReDoS scanner happy
 * on uncontrolled input). Intentionally narrower than
 * RFC 3986 `pchar`: no percent-encoding, no sub-delims, no `:`
 * or `@` — a `revkit build --base` value is an operator-chosen
 * literal, not a URL piece, and the stricter rule catches typos
 * before they land in a `<meta>` tag the browser later resolves.
 * Allowed: ASCII letters, digits, `-`, `_`, `.`, `~`, `/`. */
const BASE_ALLOWED_CODES: ReadonlySet<number> = (() => {
  const out = new Set<number>();
  for (let c = 0x30; c <= 0x39; c++) out.add(c); // 0-9
  for (let c = 0x41; c <= 0x5a; c++) out.add(c); // A-Z
  for (let c = 0x61; c <= 0x7a; c++) out.add(c); // a-z
  for (const ch of "-._~/") out.add(ch.charCodeAt(0));
  return out;
})();

/** Normalise a user-supplied `--base` argument into the canonical
 * shape Astro and the guard policy both expect: leading `/`, no
 * trailing slash, and `""` for the root deployment. Shared with
 * `site/src/lib/consumer-root.ts`'s own `normaliseBasePath` through
 * the env-var contract — the CLI writes `REVKIT_BASE_PATH` once and
 * the Astro config re-normalises it, so the two cannot drift.
 *
 * Refuses:
 *   - a protocol-relative `//host` prefix (would route the browser
 *     off-origin on resolve);
 *   - `..` or `.` segments (would escape or collapse the prefix);
 *   - empty segments (`/a//b`), which Astro happily emits but no
 *     reverse proxy understands uniformly;
 *   - NUL and ASCII control characters (would land in a `<meta>`
 *     the daemon serves — defence-in-depth against a smuggled
 *     terminator);
 *   - any character outside `BASE_ALLOWED_CODES` — `revkit build`
 *     is the only writer of this value, so a narrow charset is a
 *     catch-typos measure, not a security fence. */
export function normaliseBuildBaseArg(raw: string): { ok: true; value: string } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "/") return { ok: true, value: "" };
  if (!trimmed.startsWith("/")) {
    return {
      ok: false,
      message: `revkit build: --base must start with '/' (got ${JSON.stringify(raw)}). Example: '/review'.`,
    };
  }
  // Protocol-relative `//host/...` would turn into a cross-origin
  // URL at `new URL(path, base)` resolve time. Refuse up front —
  // a single leading `/` is the sub-path shape.
  if (trimmed.startsWith("//")) {
    return {
      ok: false,
      message: `revkit build: --base must not start with '//' (protocol-relative) (got ${JSON.stringify(raw)}). Example: '/review'.`,
    };
  }
  // Only allowed characters. The old regex `/[\s?#]/` caught just
  // whitespace / query / fragment; this blocks NUL, control
  // characters and every sub-delim, matching the narrow rule
  // documented on `BASE_ALLOWED_CODES`.
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (!BASE_ALLOWED_CODES.has(code)) {
      return {
        ok: false,
        message: `revkit build: --base contains a disallowed character ${JSON.stringify(String.fromCharCode(code))} at offset ${i} (got ${JSON.stringify(raw)}). Allowed: ASCII letters, digits, '-', '_', '.', '~', '/'.`,
      };
    }
  }
  // Strip trailing slashes without a regex to keep CodeQL's ReDoS
  // scanner happy — a `/\/+$/` on uncontrolled input is flagged as
  // polynomial even when anchored. A plain-loop trim is linear in
  // the trailing-slash run length.
  let out = trimmed;
  while (out.endsWith("/")) out = out.slice(0, -1);
  // After the trailing-slash strip, walk the segments and refuse
  // anything that would not round-trip cleanly: `..` (escape),
  // `.` (collapses), or an empty segment (`/a//b`).
  const segments = out.split("/");
  // The first segment is always empty (leading `/`); the rest
  // must be non-empty and neither `.` nor `..`.
  for (let i = 1; i < segments.length; i++) {
    const segment = segments[i];
    if (segment === undefined || segment === "") {
      return {
        ok: false,
        message: `revkit build: --base must not contain an empty segment (got ${JSON.stringify(raw)}).`,
      };
    }
    if (segment === "." || segment === "..") {
      return {
        ok: false,
        message: `revkit build: --base must not contain '.' or '..' segments (got ${JSON.stringify(raw)}).`,
      };
    }
  }
  return { ok: true, value: out };
}

/** Result shape aligned with the dispatcher's `CliResult`. */
export interface RunBuildResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Env `runBuildCommand` needs. */
export interface RunBuildEnv {
  readonly cwd: string;
  readonly version: string;
  readonly repoSlug: string;
}

/** Parse args: `--dir <consumer-root>`, `--out <dist-dir>`,
 * `--skip-check-dist` (test-only escape hatch; NEVER documented in
 * HELP). No `--skip-check`: the authoring guards are load-bearing
 * for build safety — see the confined staging walker below, which
 * catches escaping symlinks BEFORE the check would have anyway.
 * Removing --skip-check makes the two lines of defense
 * unbypassable together (a reviewer that flipped a flag would
 * otherwise skip the check and rely only on the staging refusal). */
export interface ParsedBuildArgs {
  readonly dir?: string;
  readonly out?: string;
  /** Normalised base path (`""` for root, `"/review"` for a
   * sub-path deployment). The CLI validates it here; the Astro
   * config re-normalises on read so a drifted env value fails
   * loudly at build time. */
  readonly basePath: string;
  readonly skipCheckDist: boolean;
}

export function parseBuildArgs(args: readonly string[]): { ok: true; parsed: ParsedBuildArgs } | { ok: false; message: string } {
  let dir: string | undefined;
  let out: string | undefined;
  let basePathRaw: string | undefined;
  let skipCheckDist = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dir") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return { ok: false, message: "revkit build: --dir requires a value" };
      }
      dir = next;
      i++;
    } else if (arg?.startsWith("--dir=")) {
      dir = arg.slice("--dir=".length);
    } else if (arg === "--out") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return { ok: false, message: "revkit build: --out requires a value" };
      }
      out = next;
      i++;
    } else if (arg?.startsWith("--out=")) {
      out = arg.slice("--out=".length);
    } else if (arg === "--base") {
      // #245 part 1 round 3: a sub-path deployment base path.
      // Propagated to Astro via `REVKIT_BASE_PATH` so every page
      // and asset href is emitted with the prefix at build time,
      // and the layout stamps `<meta name="revkit-base">` the
      // rail reads at runtime.
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return { ok: false, message: "revkit build: --base requires a value (e.g. '/review')" };
      }
      basePathRaw = next;
      i++;
    } else if (arg?.startsWith("--base=")) {
      basePathRaw = arg.slice("--base=".length);
    } else if (arg === "--skip-check-dist") {
      // Test-only escape hatch. Not documented in HELP; a caller
      // that sets this MUST have another output-gate in front of
      // the daemon.
      skipCheckDist = true;
    } else {
      return { ok: false, message: `revkit build: unknown argument '${arg}'` };
    }
  }
  let basePath = "";
  if (basePathRaw !== undefined) {
    const parsed = normaliseBuildBaseArg(basePathRaw);
    if (!parsed.ok) return parsed;
    basePath = parsed.value;
  }
  return {
    ok: true,
    parsed: {
      ...(dir !== undefined ? { dir } : {}),
      ...(out !== undefined ? { out } : {}),
      basePath,
      skipCheckDist,
    },
  };
}

/** Run `revkit build`. */
export async function runBuildCommand(
  args: readonly string[],
  env: RunBuildEnv,
): Promise<RunBuildResult> {
  const parsed = parseBuildArgs(args);
  if (!parsed.ok) {
    return { exitCode: 2, stdout: "", stderr: parsed.message + "\n" };
  }

  // Resolve consumer root: --dir wins; otherwise walk up from cwd
  // to the workspace marker (same rule as `revkit check`).
  let consumerRoot: string;
  if (parsed.parsed.dir !== undefined) {
    consumerRoot = resolvePath(env.cwd, parsed.parsed.dir);
    if (!existsSync(consumerRoot)) {
      return {
        exitCode: 2,
        stdout: "",
        stderr: `revkit build: --dir '${consumerRoot}' does not exist\n`,
      };
    }
  } else {
    try {
      consumerRoot = findRepoRootByPackageJson(env.cwd);
    } catch (error) {
      return { exitCode: 2, stdout: "", stderr: `${(error as Error).message}\n` };
    }
  }

  const distOutDir =
    parsed.parsed.out !== undefined
      ? resolvePath(env.cwd, parsed.parsed.out)
      : defaultConsumerDist(consumerRoot);

  const stdoutLines: string[] = [];
  stdoutLines.push(`revkit build: consumer=${prettyPath(env.cwd, consumerRoot)}`);
  stdoutLines.push(`revkit build: dist=${prettyPath(env.cwd, distOutDir)}`);

  // 1. revkit check on the consumer tree. ALWAYS runs — no
  //    --skip-check: the authoring guards catch symlink escapes,
  //    hand-rolled UI, unknown vocab, missing links and inline
  //    plot data BEFORE the build sees them. The confined staging
  //    walker (`copyConfined` in packaged.ts) is a second line of
  //    defense against escaping symlinks; both must run.
  try {
    const discovery = walkForCheckables(consumerRoot);
    const files = toCheckFiles(discovery.files, consumerRoot);
    const output = await runCheck(consumerRoot, files, discovery.symlinks, {
      online: false,
      repoSlug: env.repoSlug,
      gh: async () => ({ stdout: "", stderr: "", exitCode: 1 }),
    });
    if (output.exitCode !== 0) {
      return {
        exitCode: 1,
        stdout: stdoutLines.join("\n") + "\n",
        stderr:
          `revkit build: 'revkit check' failed on the consumer tree:\n` +
          output.lines.join("\n") +
          "\n",
      };
    }
    stdoutLines.push(`revkit build: check ok (${files.length} files)`);
  } catch (error) {
    return {
      exitCode: 1,
      stdout: stdoutLines.join("\n") + "\n",
      stderr: `revkit build: check failed: ${(error as Error).message}\n`,
    };
  }

  // 2. Packaged build.
  let result;
  try {
    result = await runPackagedBuild({
      consumerRoot,
      distOutDir,
      basePath: parsed.parsed.basePath,
    });
  } catch (error) {
    return {
      exitCode: 1,
      stdout: stdoutLines.join("\n") + "\n",
      stderr: `revkit build: astro build failed: ${(error as Error).message}\n`,
    };
  }
  stdoutLines.push(`revkit build: astro ok — packaged site ${prettyPath(env.cwd, result.packagedSiteDir)}`);
  stdoutLines.push(`revkit build: staging ${prettyPath(env.cwd, result.stagingDir)}`);

  // 3. check-dist on the built output (ADR-0012 output-gate). The
  //    build's `--base` widens the script-src allowlist from
  //    `/_astro/` to `${basePath}/_astro/` so Astro's own emitted
  //    `<script src="/review/_astro/page.*.js">` passes the gate
  //    on a sub-path build (#245 part 1 round 4 blocker 1).
  if (!parsed.parsed.skipCheckDist) {
    const diagnostics = checkDistDirectory(distOutDir, parsed.parsed.basePath);
    if (diagnostics.length > 0) {
      return {
        exitCode: 1,
        stdout: stdoutLines.join("\n") + "\n",
        stderr:
          `revkit build: 'revkit check-dist' refused the built output:\n` +
          diagnostics.map(formatDiagnostic).join("\n") +
          "\n",
      };
    }
    stdoutLines.push(`revkit build: check-dist ok`);
  }

  stdoutLines.push(``);
  stdoutLines.push(
    `Built at ${prettyPath(env.cwd, distOutDir)}. Run 'revkit serve' to review.`,
  );
  return { exitCode: 0, stdout: stdoutLines.join("\n") + "\n", stderr: "" };
}

/** Pretty-print a path relative to `cwd` when it lives inside it,
 * else absolute. Matches the shape `revkit review` uses. */
function prettyPath(cwd: string, target: string): string {
  const rel = relativePath(cwd, target);
  if (rel.startsWith("..") || rel.length === 0) return target;
  return rel;
}
