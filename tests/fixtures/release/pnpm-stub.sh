#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "run" && "${2:-}" == "build" ]]; then
  mkdir -p dist
  printf '%s' "${STUB_PNPM_BUNDLE:?}" > dist/action.js
fi
exit 0
