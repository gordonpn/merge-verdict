#!/usr/bin/env bash
set -euo pipefail

expected_sha="${1:-}"
default_branch="${2:-main}"
target_sha="$(git rev-parse HEAD)"

if [ -n "${expected_sha}" ] && [ "${#expected_sha}" -eq 40 ]; then
  if [ "${target_sha}" != "${expected_sha}" ]; then
    echo "::error::Checked out SHA ${target_sha} does not match expected checkout SHA ${expected_sha}."
    exit 1
  fi
  exit 0
fi

if [ -n "${expected_sha}" ] && [ "${#expected_sha}" -lt 40 ]; then
  default_branch="${expected_sha}"
fi

if ! git rev-parse --verify "origin/${default_branch}" >/dev/null 2>&1; then
  git fetch --no-tags --depth=1 origin "refs/heads/${default_branch}:refs/remotes/origin/${default_branch}"
fi

origin_sha="$(git rev-parse --verify "origin/${default_branch}" 2>/dev/null || true)"
if [ -z "${origin_sha}" ]; then
  echo "::error::Could not resolve origin/${default_branch} reference."
  exit 1
fi

if [ "${target_sha}" != "${origin_sha}" ]; then
  echo "::error::Checked out SHA ${target_sha} does not match origin/${default_branch} (${origin_sha})."
  exit 1
fi
