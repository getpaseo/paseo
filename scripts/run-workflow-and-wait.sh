#!/usr/bin/env bash
# Dispatches a workflow on main, waits for the run it started and prints its id.
#
#   scripts/run-workflow-and-wait.sh <workflow file> <run name> [-f key=value ...]
#
# The dispatched workflow must set `run-name` to <run name> so this script can
# tell its run apart from others. Exits non-zero when the run does not succeed,
# after printing the id so callers can still inspect the run's jobs.
set -euo pipefail

workflow="$1"
run_name="$2"
shift 2

# A minute of slack for clock skew between the runner and GitHub.
dispatched_at="$(date -u -d "-60 seconds" +%Y-%m-%dT%H:%M:%SZ)"
gh workflow run "$workflow" --ref main "$@" >&2

run_id=""
for _ in $(seq 1 60); do
  run_id="$(
    gh run list --workflow "$workflow" --event workflow_dispatch --limit 50 \
      --json databaseId,displayTitle,createdAt \
      --jq "[.[] | select(.displayTitle == \"$run_name\" and .createdAt >= \"$dispatched_at\")] | last | .databaseId // empty"
  )"
  if [[ -n "$run_id" ]]; then
    break
  fi
  sleep 10
done

if [[ -z "$run_id" ]]; then
  echo "::error::No $workflow run named \"$run_name\" started within 10 minutes." >&2
  exit 1
fi

echo "$run_id"
echo "Waiting for $GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$run_id" >&2
# `gh run watch` can stop early on a network error while the run keeps going, so
# its exit status is not the run's result. Wait until GitHub says the run completed.
until [[ "$(gh run view "$run_id" --json status --jq .status 2>/dev/null || true)" == completed ]]; do
  gh run watch "$run_id" --interval 60 >&2 || sleep 60
done
conclusion="$(gh run view "$run_id" --json conclusion --jq .conclusion)"
if [[ "$conclusion" != success ]]; then
  echo "::warning::Run $run_id finished with $conclusion." >&2
  exit 1
fi
