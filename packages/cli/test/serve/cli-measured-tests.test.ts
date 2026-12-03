// Issue #289: the fd-budget gate's self-test used to sit inside the measured
// `packages/cli` leg and spike it by ~780 descriptors. `bun test` with no
// positional argument walks test files in raw `readdir` order, so where the
// self-test landed decided whether growth cleared the 1800 budget (~1600
// early, ~2300 late across 16 CI runs). The fix is TWO parts, and both are
// pinned here:
//
//   1. `scripts/cli-measured-tests.sh` passes `bun test` an explicit
//      `LC_ALL=C`-sorted, `./`-PREFIXED file list with both gate self-tests
//      EXCLUDED: `./test/serve/fd-budget-script.test.ts` and
//      `./test/serve/cli-measured-tests.test.ts` (this file). On `bun
//      1.3.13`, a bare path like `test/a.test.ts` is treated as a FILTER
//      and `bun` runs files in raw readdir order; a `./`-prefixed path is
//      treated as a FILE and `bun` runs files in the input order (the `bun
//      honors the emitted order` test below proves this against a toy tree).
//   2. `justfile.project` runs both self-tests in their own `bun test`
//      invocation OUTSIDE `run_leg`, so neither the fd-budget-script's
//      ~780 end-to-end descriptors nor THIS file's proof-spawned `bun
//      test` child run inside the tree `scripts/fd-budget.sh` watches.
//      Measured difference (CI, sorted order): leaving this file inside
//      the tree drives the leg to peak 6158 / growth 3381; excluding it
//      settles growth at ~1580 against the 1800 budget.
//
// Why this test stays end-to-end against the SCRIPT. An earlier revision of
// the fix (and this test) only sorted the file list in JavaScript and
// compared the list with itself — a tautology that would have passed on
// f6823d0, where every emitted path lacks the `./` prefix and bun therefore
// ignores the order. The test below runs the real script against a toy tree
// whose readdir order differs from sorted order, feeds the output to a
// second `bun test`, and reads back the order each toy test appended to a
// file. On f6823d0 (bare paths) the order is readdir order and the assertion
// fails; on the fix (`./`-prefixed) the order is sorted and it passes.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

const REPO_ROOT = resolvePath(import.meta.dirname!, "..", "..", "..", "..");
const SCRIPT = resolvePath(REPO_ROOT, "scripts", "cli-measured-tests.sh");
const CLI_ROOT = resolvePath(REPO_ROOT, "packages", "cli");
/** The two gate self-tests the script excludes from the measured leg, each
 * for the same reason: both spawn heavy children that would be measured by
 * `fd-budget.sh` if they ran inside the tree it watches. */
const EXCLUDED_REL = [
  "test/serve/fd-budget-script.test.ts",
  "test/serve/cli-measured-tests.test.ts",
];
const EXCLUDED_PREFIXED = EXCLUDED_REL.map((p) => `./${p}`);

/** Spawn the real script and return its stdout file list.
 *
 * The script is the subject, so running it is the test: a TypeScript copy of
 * the shell would pass while the script that CI actually runs did something
 * else. */
async function listFiles(extraArgs: string[] = []): Promise<string[]> {
  const proc = Bun.spawn([SCRIPT, "--print-files", ...extraArgs], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(stderr, `--print-files wrote to stderr:\n${stderr}`).toBe("");
  expect(code, `--print-files exited ${code}:\n${stdout}`).toBe(0);
  return stdout.split("\n").filter((line) => line.length > 0);
}

describe("cli-measured-tests.sh file list (#289)", () => {
  test("both gate self-tests are excluded", async () => {
    const files = await listFiles();
    // Check both spellings — the script emits `./`-prefixed paths; a
    // regression that drops the prefix would also change the shape the
    // exclusion matches against.
    for (const prefixed of EXCLUDED_PREFIXED) {
      expect(
        files,
        `${prefixed} must be excluded — it runs in its own \`bun test\` invocation outside \`fd-budget.sh\`'s measured tree`,
      ).not.toContain(prefixed);
    }
    for (const rel of EXCLUDED_REL) {
      expect(files).not.toContain(rel);
    }
  });

  test("the file list is deterministic (LC_ALL=C sorted) across two consecutive runs", async () => {
    const first = await listFiles();
    const second = await listFiles();
    expect(second, "two consecutive runs must produce the same list in the same order").toEqual(
      first,
    );
    const sorted = [...first].sort();
    expect(first, "the list must be in `LC_ALL=C` sort order").toEqual(sorted);
  });

  test("every emitted path is `./`-prefixed", async () => {
    // Bun 1.3.13 treats a bare path as a FILTER (runs files in readdir
    // order) and a `./`-prefixed path as a FILE (runs them in input order).
    // Dropping the prefix would silently return the script to the pre-fix
    // behaviour. The `bun honors the emitted order` test below proves the
    // runtime half; this one guards the surface the fix depends on.
    const files = await listFiles();
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      expect(f, `every emitted path must start with "./": ${f}`).toMatch(/^\.\//);
    }
  });

  test("nested test files are listed (guards against a `-maxdepth 1` mutation)", async () => {
    // `packages/cli/test/` has deep subtrees (`test/serve/`, `test/build/`,
    // `test/review/`, …). A `-maxdepth 1` on the script's `find` would drop
    // every one of those files and silently narrow the leg to ~20% of its
    // tests. Assert that at least one nested file appears.
    const files = await listFiles();
    const nested = files.filter((f) => f.replace(/^\.\//, "").split("/").length > 2);
    expect(
      nested.length,
      "no nested test files were listed — a subtree was dropped (did `find` grow a `-maxdepth` flag?)",
    ).toBeGreaterThan(0);
  });

  test("count matches an independent glob over `packages/cli/test` (guards a dropped subtree)", async () => {
    // Count the test files with Bun's own glob and compare against the
    // script's output. A silently dropped subtree (e.g. `! -path
    // "./test/serve/*"` instead of just the two files) would show up as a
    // mismatch here even if nested files still appeared from another
    // subtree.
    const files = await listFiles();
    const glob = new Bun.Glob("test/**/*.test.ts");
    const excluded = new Set(EXCLUDED_REL);
    const independent: string[] = [];
    for await (const entry of glob.scan({ cwd: CLI_ROOT, onlyFiles: true })) {
      if (excluded.has(entry)) continue;
      independent.push(entry);
    }
    expect(
      files.length,
      `script emitted ${files.length} file(s); Bun.Glob found ${independent.length} (excluded ${[...excluded].join(", ")}). A subtree was dropped.`,
    ).toBe(independent.length);
  });

  test("the real `packages/cli` test tree contains both excluded files, so their exclusions are load-bearing", async () => {
    // Guard against an exclusion becoming a no-op if a file is ever moved.
    // The script excludes specific paths; if a path stops existing, the
    // exclusion test above still passes (the file is "not in the list")
    // while nothing is excluded any more.
    for (const rel of EXCLUDED_REL) {
      const path = resolvePath(REPO_ROOT, "packages", "cli", rel);
      const stat = await Bun.file(path).exists();
      expect(stat, `${path} must exist — the exclusion is written against this path`).toBe(
        true,
      );
    }
  });

  test("bun honors the emitted order end to end (toy tree, 5 files, readdir != sorted)", async () => {
    // The property that matters. Build a toy `test/` tree where `readdir`
    // order differs from sorted order, run the script against it, feed the
    // output to a second `bun test`, and read back the file each test
    // appended to. The observed order IS the execution order across files.
    //
    // On f6823d0 (bare paths, pre-fix) this fails: `bun test` matches each
    // bare path as a filter and runs the matching files in raw readdir
    // order, not in the sorted order the script emits. On the fix
    // (`./`-prefixed paths) `bun` runs the files in input order and the
    // observed order is the sorted one.
    //
    // ext4 htree gives this tree a readdir order that differs from the
    // alphabetical one with these five creation-ordered names; the
    // assertion below guards against that assumption drifting, so a run on
    // a filesystem that happens to keep readdir == creation order (and
    // creation order == sort order) fails loudly instead of silently
    // reporting a green test that proves nothing.
    const scratch = mkdtempSync(join(tmpdir(), "revkit-289-order-"));
    try {
      const testDir = join(scratch, "test");
      mkdirSync(testDir, { recursive: true });
      // Names are chosen so creation order and sorted order disagree (the
      // list below); on ext4 readdir order is a hash of the entries, which
      // in practice matches neither. Any order different from sorted lets
      // the assertion tell "sorted was honored" from "raw order was honored".
      const names = ["d", "c", "b", "a", "e"];
      const orderFile = join(scratch, "order.log");
      for (const n of names) {
        writeFileSync(
          join(testDir, `${n}.test.ts`),
          [
            `import { test } from "bun:test";`,
            `import { appendFileSync } from "node:fs";`,
            `test("${n}", () => { appendFileSync(process.env.ORDER_FILE!, "${n}\\n"); });`,
            "",
          ].join("\n"),
        );
      }

      // Guard the assumption: readdir order on this filesystem must differ
      // from sorted order, or the probe cannot observe the bug.
      const raw = readdirSync(testDir);
      const sorted = [...raw].sort();
      expect(
        raw.join(","),
        `readdir order matched sorted order (${raw.join(",")}). Pick different filenames so the probe can observe the fix.`,
      ).not.toEqual(sorted.join(","));

      // Run the script against the toy tree and check what it emits.
      const emitted = await listFiles(["--root", scratch]);
      const expected = [...names].sort().map((n) => `./test/${n}.test.ts`);
      expect(emitted, "the script must emit the toy list in `./`-prefixed sort order").toEqual(
        expected,
      );

      // Now spawn `bun test` directly with the emitted list. Each toy test
      // appends its name to ORDER_FILE; the file's contents ARE the order
      // bun ran the files in.
      // Create the order log before the run so the tests append to a known
      // file.
      writeFileSync(orderFile, "");
      const proc = Bun.spawn(["bun", "test", ...emitted], {
        cwd: scratch,
        env: { ...Bun.env, ORDER_FILE: orderFile },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [bOut, bErr, bCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(bCode, `toy \`bun test\` exited ${bCode}:\nstdout:\n${bOut}\nstderr:\n${bErr}`).toBe(
        0,
      );
      const observed = (await Bun.file(orderFile).text())
        .split("\n")
        .filter((l) => l.length > 0);
      expect(
        observed,
        `bun ran files in ${observed.join(",")}, not sorted order. The script's emitted paths lost their \`./\` prefix (bun treated them as filters and used readdir order).`,
      ).toEqual([...names].sort());
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
