#!/usr/bin/env bash
# Usage: complexity.sh
# Fails when a function is more complex than cccc.toml allows (docs/complexity.md), and then prints
# the most complex functions, as cccc itself does not say which ones are over.
set -uo pipefail

paths=(apps packages e2e scripts)

cccc "${paths[@]}" > /dev/null && exit 0
status=$?
echo "error: functions over the complexity limits in cccc.toml (docs/complexity.md):" >&2
cccc "${paths[@]}" --table --top-cognitive 10 >&2
cccc "${paths[@]}" --table --top-cyclomatic 10 >&2
exit "$status"
