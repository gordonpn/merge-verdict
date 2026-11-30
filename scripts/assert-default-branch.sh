#!/usr/bin/env bash
set -euo pipefail

default_branch="${1:-main}"
target_sha="$(git rev-parse HEAD)"
origin_sha="$(git rev-parse "origin/${default_branch}")"

if [ "${target_sha}" != "${origin_sha}" ]; then
  echo "::error::Checked out SHA ${target_sha} does not match origin/${default_branch} (${origin_sha})."
  exit 1
fi
