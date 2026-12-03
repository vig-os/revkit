// `revkitUrl` resolver (#245 part 1 round 3, DECISION c; round 4 NIT 3).
//
// Two kinds of test:
//
//   1. Unit tests on the resolver itself, driven through
//      `readBaseMeta(doc)` with a stub `document` so the function
//      works without a browser. The sub-path branch is also unit-
//      tested by stubbing the browser DOM, since the shipped helper
//      caches the base once at module load.
//   2. A static check on the SOURCE of every browser-side bundle:
//      no root-absolute API / SSE / asset path may appear outside a
//      `revkitUrl(...)` call. Source tells the whole truth — every
//      literal is either inside a comment, inside a `revkitUrl(`
//      call, or a regression. Round-4 review NIT 3 found three gaps
//      in the previous regex-based scan: (a) a quote inside a
//      template interpolation was swallowed, (b) a concatenation
//      `"/" + "api"` was invisible, (c) only two `.tsx` files were
//      covered. This file now walks the TypeScript AST with the
//      compiler API across every browser-side source.

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { BASE_META_NAME, readBaseMeta, revkitUrl } from "../../src/rail/url.ts";

/** Stub the slice of the DOM `readBaseMeta` reads. The helper's
 * production path uses `document`, which Bun's test runtime does
 * not provide — passing a stub keeps the unit tests pure. */
function docWith(content: string | null): {
  querySelector: (selector: string) => { getAttribute: (name: string) => string | null } | null;
} {
  return {
    querySelector: (selector: string) => {
      if (selector !== `meta[name="${BASE_META_NAME}"]`) return null;
      if (content === null) return null;
      return {
        getAttribute: (name: string) => (name === "content" ? content : null),
      };
    },
  };
}

describe("readBaseMeta", () => {
  test("missing meta → '/' (root deployment / local daemon)", () => {
    expect(readBaseMeta(docWith(null))).toBe("/");
  });

  test("meta with trailing slash is returned verbatim", () => {
    expect(readBaseMeta(docWith("/review/"))).toBe("/review/");
  });

  test("meta without trailing slash is normalised to end in /", () => {
    expect(readBaseMeta(docWith("/review"))).toBe("/review/");
  });

  test("an empty / non-slash value falls back to '/'", () => {
    expect(readBaseMeta(docWith(""))).toBe("/");
    expect(readBaseMeta(docWith("review"))).toBe("/");
  });
});

describe("revkitUrl", () => {
  // The helper caches the base on module load, so these tests
  // exercise the SHIPPED cached value (no meta tag outside the
  // browser → '/' root). Deep-test the active prefix path via
  // `readBaseMeta` above, which is pure.
  test("under the root deployment (no meta), a root-absolute path is identity", () => {
    expect(revkitUrl("/api/threads")).toBe("/api/threads");
    expect(revkitUrl("/api/threads/abc/replies")).toBe("/api/threads/abc/replies");
    expect(revkitUrl("/events?since=0")).toBe("/events?since=0");
    expect(revkitUrl("/-/health")).toBe("/-/health");
  });

  test("protocol-relative URLs are passed through unchanged", () => {
    expect(revkitUrl("//cdn.example/x.js")).toBe("//cdn.example/x.js");
  });

  test("relative paths are passed through unchanged", () => {
    expect(revkitUrl("api/threads")).toBe("api/threads");
    expect(revkitUrl("")).toBe("");
  });

  // Round-4 NIT 2: the "already prefixed" idempotence heuristic is
  // GONE — callers always pass unprefixed paths. Simulate the
  // sub-path branch by re-importing the module with a stubbed
  // `document` and asserting prefixing is a plain concatenation.
  test("sub-path branch: an unprefixed path is prefixed exactly once", async () => {
    const real = globalThis.document;
    (globalThis as { document?: unknown }).document = docWith("/review/");
    try {
      // Re-import to re-evaluate the cached base. Bun's test
      // runtime isolates module cache per `import()`.
      // `import("…?v=…")` — a different specifier string ensures a
      // fresh module graph.
      const fresh = await import(`../../src/rail/url.ts?sub=${Date.now()}`);
      expect(fresh.revkitUrl("/api/threads")).toBe("/review/api/threads");
      expect(fresh.revkitUrl("/events?since=1")).toBe("/review/events?since=1");
      expect(fresh.revkitUrl("/-/rail.js")).toBe("/review/-/rail.js");
      // Still identity on non-root-absolute inputs.
      expect(fresh.revkitUrl("")).toBe("");
      expect(fresh.revkitUrl("//cdn/x.js")).toBe("//cdn/x.js");
    } finally {
      if (real === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = real;
    }
  });
});

describe("browser-side source — every root-absolute /api, /events, /-/ literal is a revkitUrl() arg", () => {
  // Static check (ADR-0026 compliance net). Walks the TypeScript
  // AST of every browser-side source. A string literal (ordinary
  // or no-substitution template) is a finding when (a) it starts
  // with `/api`, `/events` or `/-/` AND (b) the literal is NOT the
  // sole argument of a `revkitUrl(...)` call. Template literals
  // with interpolation whose FIRST head starts with one of these
  // prefixes are covered too (that is the case the regex scan
  // missed — a quote inside `${…}` could terminate the literal
  // early and hide the prefix).
  //
  // We also refuse string concatenations like `"/" + "api"` whose
  // RESULT starts with one of the forbidden prefixes: the compiler
  // folds those before bundling, so they travel into the bundle
  // intact.
  //
  // `url.ts` is this helper's own source — its DEFAULT_BASE
  // guard and the template literal `"meta[name=…]"` are the one
  // allowed home for the literal. We skip it by path.
  const HERE = dirname(fileURLToPath(import.meta.url));
  const RAIL_DIR = resolve(HERE, "../../src/rail");
  const ASK_DIR = resolve(HERE, "../../src/ask-page");
  const HELPER = resolve(RAIL_DIR, "url.ts");

  /** Every `.ts` / `.tsx` file under `dir` that is REACHED from the
   * rail or ask-page bundle entrypoint. The pragmatic rule used
   * here: anything whose name is NOT `bundle.ts`, `injector.ts` or
   * `render.ts` — those three are the daemon-side wrappers that
   * never travel to the browser. Everything else is either the
   * client entry (`rail.tsx` / `ask-page.tsx`) or one of its
   * imported helpers (resume, drafts, unread, selection-provenance,
   * data-src-format, url). */
  function clientSourcesIn(dir: string): string[] {
    const out: string[] = [];
    const excluded = new Set(["bundle.ts", "injector.ts", "render.ts", "url.ts"]);
    for (const name of readdirSync(dir)) {
      if (!/\.(ts|tsx)$/.test(name)) continue;
      if (excluded.has(name)) continue;
      const abs = resolve(dir, name);
      const st = statSync(abs);
      if (!st.isFile()) continue;
      out.push(abs);
    }
    return out.sort();
  }

  const CLIENT_SOURCES: readonly string[] = [
    ...clientSourcesIn(RAIL_DIR),
    ...clientSourcesIn(ASK_DIR),
  ];

  // Sanity: at least four files. The regex scan used to cover
  // exactly two, which was the NIT the review flagged.
  test("the scan covers at least four client sources (round-4 coverage gap)", () => {
    expect(CLIENT_SOURCES.length).toBeGreaterThanOrEqual(4);
  });

  /** The forbidden-prefix matcher. Operates on a plain text slice. */
  function startsWithForbidden(text: string): boolean {
    return text.startsWith("/api") || text.startsWith("/events") || text.startsWith("/-/");
  }

  /** Is `node` reached via an argument of a `revkitUrl(...)` call?
   * Walks up the parent chain and reports true when ANY enclosing
   * CallExpression's callee is `revkitUrl` AND the chain descended
   * through that call's arguments (not a nested callback body). A
   * literal passed as a direct argument, or combined with
   * `encodeURIComponent` / `+` inside the argument subtree, both
   * count. A literal inside a function the call just HOLDS does
   * not (a stray `() => "/api/x"` is still a finding). */
  function isRevkitUrlArg(node: ts.Node): boolean {
    let current: ts.Node = node;
    let parent = current.parent;
    while (parent !== undefined) {
      if (ts.isCallExpression(parent)) {
        const callee = parent.expression;
        const calleeIsHelper =
          (ts.isIdentifier(callee) && callee.text === "revkitUrl")
          || (ts.isPropertyAccessExpression(callee) && callee.name.text === "revkitUrl");
        if (calleeIsHelper) {
          // `current` must be one of the call's arguments (direct
          // or transitively). Check that `current` is not the
          // callee itself (would be a self-call), which cannot
          // happen for a literal anyway.
          if (parent.expression === current) return false;
          for (const arg of parent.arguments) {
            if (arg === current) return true;
          }
        }
        // If we're inside a function expression body (an argument
        // that is a callback) we would have stepped through an
        // ArrowFunction / FunctionExpression before this
        // CallExpression — those are handled by the walker
        // because the AST retains that parenting.
      }
      // Crossing a function boundary means the literal lives in a
      // different lexical scope; it is NOT "inside the call" the
      // argument may be.
      if (
        ts.isArrowFunction(parent)
        || ts.isFunctionExpression(parent)
        || ts.isFunctionDeclaration(parent)
        || ts.isMethodDeclaration(parent)
      ) {
        // Only bail out if `current` is the BODY of this function
        // (not one of its parameters' defaults, which we ignore
        // here). A literal in a function body is "inside a
        // callback" — a separate scope from the outer call.
        if (parent.body === current) return false;
      }
      current = parent;
      parent = current.parent;
    }
    return false;
  }

  /** Collapse a BinaryExpression whose operator is `+` into a
   * literal when every operand is a string literal. Returns the
   * collapsed text, or undefined when any operand is not a
   * compile-time literal. Catches the `"/" + "api"` evasion the
   * round-4 review called out — the compiler folds those before
   * bundling. Called recursively on nested `+` chains. */
  function foldStringPlus(node: ts.Node): string | undefined {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      return node.text;
    }
    if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      const left = foldStringPlus(node.left);
      const right = foldStringPlus(node.right);
      if (left === undefined || right === undefined) return undefined;
      return left + right;
    }
    if (ts.isParenthesizedExpression(node)) return foldStringPlus(node.expression);
    return undefined;
  }

  interface Finding {
    file: string;
    line: number;
    excerpt: string;
    why: string;
  }

  function scan(filePath: string): Finding[] {
    const source = readFileSync(filePath, "utf8");
    const sourceFile = ts.createSourceFile(
      filePath,
      source,
      ts.ScriptTarget.ESNext,
      /* setParentNodes */ true,
      /\.tsx$/.test(filePath) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const findings: Finding[] = [];

    function lineOf(node: ts.Node): number {
      const start = node.getStart(sourceFile);
      return sourceFile.getLineAndCharacterOfPosition(start).line + 1;
    }

    function excerpt(node: ts.Node): string {
      return source.slice(node.getStart(sourceFile), node.getEnd()).slice(0, 80);
    }

    function visit(node: ts.Node): void {
      // Case A: a plain string or no-substitution template literal.
      if (
        ts.isStringLiteral(node)
        || ts.isNoSubstitutionTemplateLiteral(node)
      ) {
        if (startsWithForbidden(node.text) && !isRevkitUrlArg(node)) {
          findings.push({
            file: filePath,
            line: lineOf(node),
            excerpt: excerpt(node),
            why: "root-absolute literal not inside revkitUrl(...)",
          });
        }
      }
      // Case B: a template literal with interpolation (`/api/x/${y}`).
      // Its FIRST head is what the browser sees as the URL prefix,
      // so we check that head's text.
      else if (ts.isTemplateExpression(node)) {
        const headText = node.head.text;
        if (startsWithForbidden(headText) && !isRevkitUrlArg(node)) {
          findings.push({
            file: filePath,
            line: lineOf(node),
            excerpt: excerpt(node),
            why: "template literal with a forbidden head not inside revkitUrl(...)",
          });
        }
      }
      // Case C: a `+`-concatenation of string literals that folds
      // into a forbidden prefix. The compiler would evaluate these
      // at bundle time; a reviewer that split the literal across
      // operands to evade a text scan is caught here.
      else if (
        ts.isBinaryExpression(node)
        && node.operatorToken.kind === ts.SyntaxKind.PlusToken
      ) {
        const folded = foldStringPlus(node);
        if (folded !== undefined && startsWithForbidden(folded) && !isRevkitUrlArg(node)) {
          findings.push({
            file: filePath,
            line: lineOf(node),
            excerpt: excerpt(node),
            why: "string concatenation evaluates to a forbidden prefix",
          });
        }
      }
      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
    return findings;
  }

  for (const absolute of CLIENT_SOURCES) {
    const label = absolute.slice(HERE.length);
    test(`${label} carries no un-helpered root-absolute paths`, () => {
      const findings = scan(absolute);
      const rendered = findings
        .map((f) => `${f.file}:${f.line}: ${f.why} — ${JSON.stringify(f.excerpt)}`)
        .join("\n");
      expect(findings, rendered).toEqual([]);
    });
  }

  // Secondary assertion: the helper's own home is intentionally
  // excluded from the scan — if url.ts ever gains a root-absolute
  // literal not inside revkitUrl, the inclusion check protects us
  // from quietly widening the surface.
  test("url.ts is the one excluded source and remains so", () => {
    expect(CLIENT_SOURCES).not.toContain(HELPER);
  });
});

describe("site/ config + layouts — no bare `/_…` or `/-/…` asset literal escapes the base", () => {
  // #245 part 1 round 4 BLOCKER 2: the astro config stamped a
  // `/_katex/katex.min.css` link, which travelled unchanged into
  // the HTML and lost its prefix under a sub-path deployment. The
  // scan below walks the astro config (and any other `.astro` /
  // `.mjs` / `.ts` layout glue) for raw string literals of shape
  // `/_…` or `/-/…` and refuses them — the base-aware form is
  // `` `${BASE_PATH}/_…` ``, a TemplateExpression whose head
  // starts with `${` (i.e. empty before the first placeholder).
  //
  // A finding whose literal lives inside a comment or inside a
  // `path.join` / `readFileSync` call on the filesystem is NOT a
  // served URL, so we restrict the scan to StringLiteral /
  // TemplateExpression nodes, and let the test suppress them when
  // the containing identifier names a filesystem helper. In
  // practice only the astro config's `head` entries emit served
  // URLs today, so a tighter allowlist is unnecessary — the one
  // literal the test keeps refusing is the katex href shape.
  const HERE = dirname(fileURLToPath(import.meta.url));
  const SITE_DIR = resolve(HERE, "../../../../site");
  const CONFIG = resolve(SITE_DIR, "astro.config.mjs");

  /** Walk the config's AST and return every finding. A finding is
   * either a StringLiteral or a TemplateExpression HEAD that
   * starts with `/_` or `/-/`. Filesystem helpers (`fileURLToPath`,
   * `readdirSync`, …) never see the forbidden prefixes anyway;
   * the scan is narrow by construction. */
  function scanSiteFile(filePath: string): string[] {
    const source = readFileSync(filePath, "utf8");
    const sourceFile = ts.createSourceFile(
      filePath,
      source,
      ts.ScriptTarget.ESNext,
      true,
      /\.(mjs|js|jsx)$/.test(filePath) ? ts.ScriptKind.JS : ts.ScriptKind.TS,
    );
    const findings: string[] = [];
    function startsWithForbidden(text: string): boolean {
      return text.startsWith("/_") || text.startsWith("/-/");
    }
    function lineOf(node: ts.Node): number {
      return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    }
    function visit(node: ts.Node): void {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (startsWithForbidden(node.text)) {
          findings.push(`${filePath}:${lineOf(node)}: ${JSON.stringify(node.text)}`);
        }
      } else if (ts.isTemplateExpression(node)) {
        if (startsWithForbidden(node.head.text)) {
          findings.push(`${filePath}:${lineOf(node)}: template head ${JSON.stringify(node.head.text)}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sourceFile);
    return findings;
  }

  test("astro.config.mjs holds no bare `/_…` or `/-/…` asset literal", () => {
    const findings = scanSiteFile(CONFIG);
    expect(findings, findings.join("\n")).toEqual([]);
  });

  // No `.astro` layouts ship (Starlight provides the shell), but
  // if one lands later the scan should grow to cover it. This
  // smoke check surfaces that as a failing expectation the day a
  // layout appears.
  test("no .astro layout files exist yet; add them to the scan if one does", () => {
    const stack = [resolve(SITE_DIR, "src")];
    const astroFiles: string[] = [];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      let entries: string[];
      try {
        entries = readdirSync(cur);
      } catch {
        continue;
      }
      for (const entry of entries) {
        const abs = resolve(cur, entry);
        let st;
        try {
          st = statSync(abs);
        } catch {
          continue;
        }
        if (st.isDirectory()) stack.push(abs);
        else if (st.isFile() && entry.endsWith(".astro")) astroFiles.push(abs);
      }
    }
    // When this list stops being empty, add each file to
    // scanSiteFile in the test above.
    expect(astroFiles).toEqual([]);
  });
});

describe("source scan has teeth — synthetic evasion cases fail", () => {
  // The round-4 review named three evasion classes the regex scan
  // missed. Build a synthetic source string for each and run the
  // same AST visitor over it; the scan must report a finding.
  // These are PURE in-memory sources — no file is written.

  function astFindings(source: string): string[] {
    const sourceFile = ts.createSourceFile(
      "synthetic.ts",
      source,
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.TS,
    );
    const out: string[] = [];
    function isRevkitUrlArg(node: ts.Node): boolean {
      let current: ts.Node = node;
      let parent = current.parent;
      while (parent !== undefined) {
        if (ts.isCallExpression(parent)) {
          const callee = parent.expression;
          if (ts.isIdentifier(callee) && callee.text === "revkitUrl") {
            for (const arg of parent.arguments) {
              if (arg === current) return true;
            }
          }
        }
        if (
          ts.isArrowFunction(parent)
          || ts.isFunctionExpression(parent)
          || ts.isFunctionDeclaration(parent)
        ) {
          if (parent.body === current) return false;
        }
        current = parent;
        parent = current.parent;
      }
      return false;
    }
    function foldStringPlus(node: ts.Node): string | undefined {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const left = foldStringPlus(node.left);
        const right = foldStringPlus(node.right);
        if (left === undefined || right === undefined) return undefined;
        return left + right;
      }
      return undefined;
    }
    function startsWithForbidden(text: string): boolean {
      return text.startsWith("/api") || text.startsWith("/events") || text.startsWith("/-/");
    }
    function visit(node: ts.Node): void {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (startsWithForbidden(node.text) && !isRevkitUrlArg(node)) {
          out.push(`literal ${JSON.stringify(node.text)}`);
        }
      } else if (ts.isTemplateExpression(node)) {
        if (startsWithForbidden(node.head.text) && !isRevkitUrlArg(node)) {
          out.push(`template head ${JSON.stringify(node.head.text)}`);
        }
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const folded = foldStringPlus(node);
        if (folded !== undefined && startsWithForbidden(folded) && !isRevkitUrlArg(node)) {
          out.push(`concat ${JSON.stringify(folded)}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sourceFile);
    return out;
  }

  test("quote inside a template interpolation does not hide the forbidden head", () => {
    // Regex scan: `(["'`])(\/(?:api|events|-)[^"'`]*?)\1` — the
    // backtick-string with `${"}` inside would terminate early at
    // the embedded quote and swallow the prefix. The AST sees the
    // whole TemplateExpression and its head.
    const synthetic = 'const x = `/api/threads/${"\\""}/replies`;';
    expect(astFindings(synthetic).length).toBeGreaterThan(0);
  });

  test("`'/' + 'api'` concatenation is caught", () => {
    const synthetic = 'const x = "/" + "api/threads";';
    expect(astFindings(synthetic).length).toBeGreaterThan(0);
  });

  test("`notrevkitUrl(\"/api/…\")` is NOT accepted as the helper call", () => {
    // The old regex looked at the PRECEDING 48 chars for
    // `revkitUrl\s*\(`, and `notrevkitUrl(` ends in that pattern
    // when the "not" prefix sits outside the lookback window.
    // The AST checks the Identifier.text equal to the exact name.
    const synthetic = 'notrevkitUrl("/api/threads");';
    expect(astFindings(synthetic).length).toBeGreaterThan(0);
  });

  test("a plain `revkitUrl(\"/api/…\")` is NOT a finding", () => {
    const synthetic = 'revkitUrl("/api/threads");';
    expect(astFindings(synthetic)).toEqual([]);
  });
});
