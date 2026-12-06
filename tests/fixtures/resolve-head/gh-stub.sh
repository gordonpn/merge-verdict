#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${STUB_GH_LOG:-}" ]]; then
  printf '%s\n' "$*" >> "$STUB_GH_LOG"
fi
if [[ -n "${STUB_GH_STDOUT:-}" ]]; then
  printf '%s\n' "$STUB_GH_STDOUT"
fi
if [[ -n "${STUB_GH_STDERR:-}" ]]; then
  printf '%s\n' "$STUB_GH_STDERR" >&2
fi
exit "${STUB_GH_EXIT:-0}"
