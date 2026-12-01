#!/usr/bin/env bash
set -euo pipefail

if [ "${1:-}" = "ls-files" ]; then
  exit 2
fi

exec "${ASSERT_TEST_REAL_GIT:?}" "$@"
