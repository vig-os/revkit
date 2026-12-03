// `spawnAstroBuild` throws a TYPED signal error (#251 round 6
// BLOCKER). The old `.message.includes("terminated by signal")`
// detector in `build/cli.ts` and `serve/cli.ts` string-matched a
// phrase that astro's own stderr tail can legitimately carry, so a
// genuine `exit 1` compile error whose output quoted it was
// misclassified as a signal kill and no start-failure record was
// written. The fix is a typed error class — callers branch on
// `error instanceof AstroBuildSignalError` and never read the
// message.
//
// This file DELIBERATELY DOES NOT STATICALLY IMPORT the class.
// Overlaid onto c3fdf13 the class does not exist, and the test
// must still COMPILE so the assertions below can fail by
// assertion (not by a missing-export syntax error). We detect the
// typed class by constructor name instead.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnAstroBuild, type SpawnLike, type SpawnResult } from "../../src/review/build.ts";

describe("spawnAstroBuild — typed signal classification (#251 round 6 BLOCKER)", () => {
  let scratch: string;
  let astroBin: string;
  let astroRoot: string;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "revkit-sig-typed-"));
    astroBin = join(scratch, "fake-astro");
    writeFileSync(astroBin, "", { mode: 0o755 });
    chmodSync(astroBin, 0o755);
    astroRoot = join(scratch, "root");
    mkdirSync(astroRoot, { recursive: true });
    writeFileSync(join(astroRoot, "astro.config.mjs"), "export default {};\n");
  });
  afterEach(() => {
    if (existsSync(scratch)) rmSync(scratch, { recursive: true, force: true });
  });

  function stub(result: SpawnResult): SpawnLike {
    return async () => result;
  }

  test("an EXTERNAL signal kill throws a TYPED AstroBuildSignalError (NOT a plain Error)", async () => {
    // Pre-fix (c3fdf13): spawnAstroBuild threw a plain
    // `new Error("astro build terminated by signal (SIGKILL)")`.
    // The caller then string-matched the phrase in `.message`,
    // which worked for a true signal kill but also matched any
    // exit-N error whose stderr tail quoted the phrase. Post-fix:
    // the throw is a typed class and `instanceof` (equivalently
    // `error.constructor.name === "AstroBuildSignalError"`) is the
    // only signal check.
    const spawn = stub({
      exitCode: 137,
      stdout: "",
      stderr: "",
      signalCode: "SIGKILL",
    });
    let thrown: unknown;
    try {
      await spawnAstroBuild({
        astroBin,
        astroRoot,
        outDir: join(scratch, "out"),
        spawn,
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeDefined();
    // Pre-fix: `(thrown as Error).constructor.name === "Error"`
    // → fails THIS assertion. Post-fix: it's
    // `"AstroBuildSignalError"`.
    expect((thrown as Error).constructor.name).toBe("AstroBuildSignalError");
    // The typed class carries `signal` / `exitCode` / `aborted`
    // fields — every caller branches on these, not on message
    // string-matching.
    const err = thrown as Error & {
      signal?: string | null;
      exitCode?: number;
      aborted?: boolean;
    };
    expect(err.aborted).toBe(false);
    expect(err.signal).toBe("SIGKILL");
    expect(err.exitCode).toBe(137);
  });

  test("an INTERNAL AbortController abort throws the TYPED error with aborted: true", async () => {
    // Our own SIGINT/SIGTERM-driven abort.
    const ac = new AbortController();
    ac.abort();
    const spawn = stub({
      exitCode: 143,
      stdout: "",
      stderr: "",
      signalCode: null,
    });
    let thrown: unknown;
    try {
      await spawnAstroBuild({
        astroBin,
        astroRoot,
        outDir: join(scratch, "out"),
        spawn,
        signal: ac.signal,
      });
    } catch (e) {
      thrown = e;
    }
    expect((thrown as Error).constructor.name).toBe("AstroBuildSignalError");
    expect((thrown as Error & { aborted?: boolean }).aborted).toBe(true);
  });

  test("probe: a fake astro that EXITS 1 with 'terminated by signal' in stderr throws a PLAIN Error (NOT the typed class)", async () => {
    // The architect's probe (#251 round 6 BLOCKER): a genuine
    // `exit 1` compile error whose stderr quotes the signal phrase.
    // The pre-fix classifier in `build/cli.ts`/`serve/cli.ts`
    // string-matched this phrase and wrongly flagged it signal-
    // terminated. The runtime shape of the thrown error itself is
    // the same pre- and post-fix (a plain `Error`); the behavioural
    // difference lives downstream in the TYPED `instanceof`
    // detection, covered by `serve/cli.test.ts`'s round-6 BLOCKER
    // test ("writes a start-failure record when the message
    // contains 'terminated by signal'").
    const spawn = stub({
      exitCode: 1,
      stdout: "",
      stderr: "The worker was terminated by signal {SIGKILL}",
      signalCode: null,
    });
    let thrown: unknown;
    try {
      await spawnAstroBuild({
        astroBin,
        astroRoot,
        outDir: join(scratch, "out"),
        spawn,
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeDefined();
    // The core assertion: the thrown error is NOT the typed signal
    // class.
    expect((thrown as Error).constructor.name).toBe("Error");
  });
});
