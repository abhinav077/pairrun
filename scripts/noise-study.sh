#!/usr/bin/env bash
# The A/A noise study (spec H7, M5): compares the same commit with itself,
# once for each set of noise study switches, and keeps every result.json.
# On one machine every setting runs, so their spreads can be compared on the
# same hardware; the order rotates with --round, so no setting always runs
# first (a machine is often busier just after it starts).
#
#   scripts/noise-study.sh [--rounds N] [--first-round K] [--pairs N] [--out DIR]
#
# Then: pairrun calibrate-report DIR
#
# Run it from the repository's root after `pnpm build`. Each comparison builds
# and starts the example shop twice, so a round of all settings takes about
# 45 minutes on a 4-CPU machine.
set -euo pipefail

rounds=1
first_round=0
pairs=40
out=noise

while [ $# -gt 0 ]; do
  case "$1" in
    --rounds) rounds=$2; shift 2 ;;
    --first-round) first_round=$2; shift 2 ;;
    --pairs) pairs=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 4 ;;
  esac
done

plain=examples/shop/pairrun.yml
compose=examples/shop/pairrun.compose.yml
# config|switches. "default" is what every comparison does.
settings=(
  "$plain|default"
  "$plain|pause=off"
  "$plain|block=route"
  "$plain|block=off"
  "$plain|cpuset=on"
  "$plain|ramdisk=on"
  "$plain|cpuset=on,ramdisk=on"
  "$compose|default"
  "$compose|healthchecks=quiet"
)
count=${#settings[@]}
# Comparisons that broke (exit 3 or more, or an app that failed): the study
# goes on with the other settings, then fails at the end, so a job with
# missing data is never green.
failed=0

for ((round = first_round; round < first_round + rounds; round++)); do
  for ((i = 0; i < count; i++)); do
    entry=${settings[$(((i + round) % count))]}
    config=${entry%%|*}
    switches=${entry#*|}
    mode=$([ "$config" = "$compose" ] && echo compose || echo plain)
    dir="$out/$mode-${switches//[=,]/_}"
    mkdir -p "$dir"
    echo "== round $round: $mode, $switches ($(date -u +%H:%M:%S))"
    set +e
    node packages/cli/dist/bin.js compare --base HEAD --pr HEAD --config "$config" \
      --pairs "$pairs" --study "$switches" --json --out "$dir" > "$dir/last.json" 2> "$dir/last.log"
    code=$?
    set -e
    # Stopped (Ctrl-C, or the job was cancelled): stop the whole study.
    if [ "$code" -eq 130 ]; then echo 'stopped' >&2; exit 130; fi
    # 0 pass, 2 inconclusive; 1 is a false alarm, kept like any other result,
    # unless it's an app that failed to build or start (then nothing was measured).
    outcome=$(jq -r '.outcome // "no result"' "$dir/last.json" 2>/dev/null || echo 'no result')
    app=$(jq -r '.appFailure.stage // empty' "$dir/last.json" 2>/dev/null || true)
    if [ "$code" -ge 3 ] || [ -n "$app" ]; then
      echo "   exit $code: failed${app:+ (the app failed: $app)}"
      tail -n 20 "$dir/last.log"
      failed=$((failed + 1))
    else
      echo "   exit $code: $outcome"
    fi
    # Traces are large and not needed here; result.json has every sample.
    rm -rf "$dir"/compare-*/diagnostics
    rm -f "$dir/last.json"
  done
done

if [ "$failed" -gt 0 ]; then
  echo "$failed comparison(s) failed" >&2
  exit 1
fi
if ! find "$out" -name result.json | grep -q .; then
  echo 'no results were saved' >&2
  exit 1
fi
