// Issue #289: the gate's self-test used to sit inside the measured `packages/cli`
// leg and spike it by ~780 descriptors. `bun test` walks test files in raw
// `readdir` order, so where the self-test landed decided whether growth cleared
// the 1800 budget or not (~1630 early, ~2300 late across 16 CI runs). The fix
// is TWO parts, and both are tested here:
//
//   1. `scripts/cli-measured-tests.sh` passes `bun test` an explicit
//      `LC_ALL=C`-sorted file list with `test/serve/fd-budget-script.test.ts`
//      EXCLUDED. The sort means adding a file in `test/serve/` shifts no
//      other file's position.
//   2. `justfile.project` runs the self-test in its own `bun test`
//      invocation OUTSIDE `run_leg`, so its planted descriptors are not
//      inside the tree `scripts/fd-budget.sh` watches.
//
// WHY THIS TEST, AND WHY IT IS NOT A BUN-TEST OF THE BUDGET ITSELF. The
// property that matters — adding a file in `test/serve/` no longer moves
// growth — is deterministic by construction, not statistical, so asserting
// the construction is a stronger test than running `bun test` twice and
// comparing growth. Two runs of `bun test` measure a noisy quantity against
// a ~170-descriptor budget margin; a verdict on sort order cannot be flaky.
//
// A separate documented measurement runs the real cli leg before and after a
// dummy `test/serve/` file is added and reports the two growth numbers — see
// the issue #289 PR body. That measurement is a smoke check on this test's
// premise; this test is the one CI reads.

import { describe, expect, test } from "bun:test";
import { resolve as resolvePath } from "node:path";

const REPO_ROOT = resolvePath(import.meta.dirname!, "..", "..", "..", "..");
const SCRIPT = resolvePath(REPO_ROOT, "scripts", "cli-measured-tests.sh");

/** Spawn the real script with `--print-files` and return its file list.
 *
 * The script is the subject, so running it is the test: a TypeScript copy of
 * the shell would pass while the script that CI actually runs did something
 * else. */
async function listFiles(): Promise<string[]> {
  const proc = Bun.spawn([SCRIPT, "--print-files"], { stdout: "pipe", stderr: "pipe" });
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
  test("the gate self-test is excluded", async () => {
    const files = await listFiles();
    expect(
      files,
      "`fd-budget-script.test.ts` must be excluded — it runs in its own `bun test` invocation outside `fd-budget.sh`'s measured tree",
    ).not.toContain("test/serve/fd-budget-script.test.ts");
  });

  test("the file list is deterministic (LC_ALL=C sorted) across two consecutive runs", async () => {
    const first = await listFiles();
    const second = await listFiles();
    expect(second, "two consecutive runs must produce the same list in the same order").toEqual(
      first,
    );
    // And the order itself must be the sorted one, because that is what makes
    // "adding one file shifts nothing else" true.
    const sorted = [...first].sort();
    expect(first, "the list must be in `LC_ALL=C` sort order").toEqual(sorted);
  });

  test("inserting a new `test/serve/` filename shifts no other file", async () => {
    // The property the issue's "adding one file flipped the readdir order"
    // directly denies. A sorted list inserts an element at its position and
    // leaves the rest alone; the self-test (excluded) is not in the list to
    // move at all, which is the point of the exclusion.
    const files = await listFiles();
    const dummy = "test/serve/zzz-order-probe.test.ts";
    const withDummy = [...files, dummy].sort();
    const dummyAt = withDummy.indexOf(dummy);
    expect(dummyAt).toBeGreaterThanOrEqual(0);
    // Every file before the insertion point must sit at the same index as
    // before, and every file after it must sit exactly one index higher.
    for (let i = 0; i < dummyAt; i++) {
      expect(withDummy[i], `file at index ${i} must not move`).toBe(files[i]!);
    }
    for (let i = dummyAt + 1; i < withDummy.length; i++) {
      expect(withDummy[i], `file at index ${i} must have shifted exactly one slot`).toBe(
        files[i - 1]!,
      );
    }
  });

  test("the real `packages/cli` test tree contains the self-test, so its exclusion is load-bearing", async () => {
    // Guard against the exclusion becoming a no-op if the file is ever moved.
    // The script excludes a specific path; if that path stops existing, the
    // test above still passes (the file is "not in the list") while nothing
    // is excluded any more.
    const path = resolvePath(REPO_ROOT, "packages", "cli", "test", "serve", "fd-budget-script.test.ts");
    const stat = await Bun.file(path).exists();
    expect(stat, `${path} must exist — the exclusion is written against this path`).toBe(true);
  });
});
