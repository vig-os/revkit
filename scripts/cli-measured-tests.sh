#!/usr/bin/env bash
# Run `bun test` for the measured `packages/cli` leg of `just test`.
#
# Issue #289. On `bun 1.3.13`, `bun test <paths>` takes path arguments
# IN TWO DIFFERENT MODES, decided by the shape of each argument:
#
#   - a bare path like `test/a.test.ts` is treated as a FILTER — `bun`
#     still walks `test/**/*.test.ts` in raw readdir order, matches
#     files against the filter, and runs the matches in readdir order.
#   - a path with an explicit prefix like `./test/a.test.ts` (or a
#     `test/**` glob that `bun` itself expands) is treated as a FILE,
#     and `bun` runs the files in the input order.
#
# Verified locally on bun 1.3.13: `bun test t/a.test.ts t/b.test.ts
# t/c.test.ts` ran b, a, c (the directory's readdir order) while
# `bun test ./t/a.test.ts ./t/b.test.ts ./t/c.test.ts` ran a, b, c.
# `packages/cli/test/serve/cli-measured-tests.test.ts` pins the
# property end to end against a toy tree of 5 files whose readdir
# order differs from sorted order.
#
# The gate's own self-test (`test/serve/fd-budget-script.test.ts`)
# used to spawn ~780 descriptors inside the measured tree via its
# end-to-end children. When `readdir` placed the self-test late in
# the run the ~780 spike sat on top of the per-cycle #87 leak and
# growth cleared the 1800 budget; when it ran early, growth stayed
# near the steady value. A single unrelated `test/serve/` file (PRs
# #280, #283) could flip that position, failing the gate without
# adding a leak.
#
# This script fixes order by passing bun test an explicit
# `LC_ALL=C`-sorted, `./`-PREFIXED file list and excludes TWO files
# from it, each for the same reason: they are the gate's own
# self-tests and running them inside the measured tree would be the
# gate measuring itself.
#
#   - `./test/serve/fd-budget-script.test.ts` spawns ~780 descriptors
#     via end-to-end children that drive `scripts/fd-budget.sh` over
#     a real child; inside the measured tree its spike sits on top of
#     the per-cycle #87 leak and clears the 1800 growth budget.
#   - `./test/serve/cli-measured-tests.test.ts` is this script's own
#     end-to-end proof — one of its tests spawns a full `bun test`
#     child over a toy tree to assert bun honored the emitted order;
#     that child briefly opens hundreds of module-graph descriptors
#     inside the measured tree and the same growth ceiling fires.
#
# The justfile runs both files separately, OUTSIDE `fd-budget.sh`'s
# measured tree. When developer `*args` are given to `just test`,
# they are passed through to bun test and the exclusions are skipped
# (a developer running a specific file is not asking for the
# full-leg ordering guard; the guard's subject is CI's no-args run).
#
# Invoked by `justfile.project` as:
#   ./scripts/cli-measured-tests.sh --timeout <ms> [<bun-test-args>...]
#
# All arguments after `--timeout <ms>` are forwarded to `bun test`
# verbatim.
#
# `--root <dir>`, used only by `cli-measured-tests.test.ts`, points
# the script at a toy `test/` tree so the end-to-end proof above can
# run against a controlled fixture. It is not a user flag.
set -euo pipefail

timeout_ms=""
print_files=0
root=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --timeout)
      timeout_ms="${2:?--timeout needs a value}"
      shift 2
      ;;
    --root)
      root="${2:?--root needs a value}"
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

if [ -n "$root" ]; then
  cd "$root"
else
  cd "$(dirname "$0")/.."
  cd packages/cli
fi

if [ "$print_files" -eq 0 ] && [ "$#" -gt 0 ]; then
  # Developer filter: pass straight through, no ordering guard.
  if [ -n "$timeout_ms" ]; then
    exec bun test --timeout "$timeout_ms" "$@"
  else
    exec bun test "$@"
  fi
fi

# CI / no-args path: deterministic sorted, `./`-prefixed file list, with
# the gate self-test excluded (it is run separately, outside the measured
# tree).
mapfile -t files < <(
  find ./test -type f -name "*.test.ts" \
    ! -path "./test/serve/fd-budget-script.test.ts" \
    ! -path "./test/serve/cli-measured-tests.test.ts" |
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
