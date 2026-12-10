#!/usr/bin/env bash
set -euo pipefail

log="${STUB_GH_LOG:?}"
printf '%s\n' "$*" >> "$log"
if [[ "${1:-}" == "release" && "${2:-}" == "view" ]]; then
  if [[ "${STUB_GH_RELEASE_VIEW:-missing}" == "error" ]]; then
    echo "HTTP 500" >&2
    exit 1
  fi
  echo "release not found" >&2
  exit 1
fi
if [[ "${1:-}" == "api" ]]; then
  printf 'api-called\n' >> "$log"
  exit 0
fi
if [[ "${1:-}" == "release" && "${2:-}" == "create" ]]; then
  previous=""
  for arg in "$@"; do
    if [[ "$previous" == "--notes-file" ]]; then
      cat "$arg" >> "$log"
    fi
    previous="$arg"
  done
  exit 0
fi
printf 'unexpected gh args\n' >> "$log"
exit 1
