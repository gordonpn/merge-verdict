#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${STUB_SLEEP_LOG:-}" ]]; then
  printf '%s\n' "$*" >> "$STUB_SLEEP_LOG"
fi
exit 0
