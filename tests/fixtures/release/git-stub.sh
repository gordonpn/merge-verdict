#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "ls-remote" && "${STUB_GIT_LS_REMOTE:-ok}" != "ok" ]]; then
  if [[ "${STUB_GIT_LS_REMOTE}" == "missing" ]]; then
    exit 2
  fi
  echo "fatal: unable to access origin" >&2
  exit 128
fi

exec "${STUB_REAL_GIT:?}" "$@"
