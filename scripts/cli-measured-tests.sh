#!/usr/bin/env bash
# Run `bun test` for the measured `packages/cli` leg of `just test`.
#
# Issue #289. `bun test` with no positional argument walks `test/**/*.test.ts`
# in raw readdir order, and the gate's own self-test
# (`test/serve/fd-budget-script.test.ts`) spawns ~780 descriptors inside the
# measured tree via its end-to-end children. When `readdir` places the self-test
# late in the run the ~780 spike sits on top of the per-cycle #87 leak and
# growth clears the 1800 budget; when it runs early, growth stays near the
# steady value. A single unrelated `test/serve/` file (PRs #280, #283) can flip
# that position, failing the gate without adding a leak.
#
# This script fixes order by passing bun test an explicit `LC_ALL=C`-sorted file
# list and excludes `test/serve/fd-budget-script.test.ts` from it — the
# justfile runs that self-test separately, OUTSIDE `fd-budget.sh`'s measured
# tree. When developer `*args` are given to `just test`, they are passed
# through to bun test and the exclusion is skipped (a developer running a
# specific file is not asking for the full-leg ordering guard; the guard's
# subject is CI's no-args run).
#
# Invoked by `justfile.project` as:
#   ./scripts/cli-measured-tests.sh --timeout <ms> [<bun-test-args>...]
#
# All arguments after `--timeout <ms>` are forwarded to `bun test` verbatim.
set -euo pipefail

timeout_ms=""
print_files=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --timeout)
      timeout_ms="${2:?--timeout needs a value}"
      shift 2
      ;;
    --print-files)
      # Print the sorted, exclusion-applied file list to stdout and exit 0.
      # This is the hook the determinism test uses: a shell gate the test can
      # observe without spawning `bun test` or running any measurement.
      print_files=1
      shift
      ;;
    --)
      shift
      break
      ;;
    *)
      break
      ;;
  esac
done

cd "$(dirname "$0")/.."
cd packages/cli

if [ "$print_files" -eq 0 ] && [ "$#" -gt 0 ]; then
  # Developer filter: pass straight through, no ordering guard.
  if [ -n "$timeout_ms" ]; then
    exec bun test --timeout "$timeout_ms" "$@"
  else
    exec bun test "$@"
  fi
fi

# CI / no-args path: deterministic sorted file list, with the gate self-test
# excluded (it is run separately, outside the measured tree).
mapfile -t files < <(
  find test -type f -name "*.test.ts" \
    ! -path "test/serve/fd-budget-script.test.ts" |
    LC_ALL=C sort
)

if [ "${#files[@]}" -eq 0 ]; then
  printf 'cli-measured-tests: no test files found under test/\n' >&2
  exit 1
fi

if [ "$print_files" -eq 1 ]; then
  printf '%s\n' "${files[@]}"
  exit 0
fi

if [ -n "$timeout_ms" ]; then
  exec bun test --timeout "$timeout_ms" "${files[@]}"
else
  exec bun test "${files[@]}"
fi
