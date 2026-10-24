#!/usr/bin/env bash
# Usage: deploy-scope.sh <env> [full]
# Prints "infra=false" when nothing outside config/ changed since the last successful deploy of <env>
# (so the deploy workflow only applies the config), and "infra=true" otherwise. Every change outside
# config/ in the tree of a successful deploy was deployed by it, which is why it is the base to compare
# with (as trees, so ancestry does not matter). Without such a deploy, or when its commit is not in
# the history, everything is deployed. Needs `gh` (GH_TOKEN) and the full git history.
set -euo pipefail

env="$1"
full="${2:-false}"

if [ "$full" = "true" ]; then
  echo "infra=true"
  exit 0
fi

# run-name of the deploy workflow is "deploy <env>".
base="$(gh run list --workflow deploy.yml --status success --limit 100 --json headSha,displayTitle \
  --jq "[.[] | select(.displayTitle == \"deploy $env\")][0].headSha // empty")"
echo "last successful deploy of $env: ${base:-none}" >&2

# git diff fails (exit 128) for an unknown commit, which also falls back to the full deploy.
if [ -n "$base" ] && git diff --quiet "$base" HEAD -- . ':!config'; then
  echo "infra=false"
else
  echo "infra=true"
fi
