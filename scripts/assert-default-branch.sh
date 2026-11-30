#!/usr/bin/env bash
set -euo pipefail

default_branch="${1:-${DEFAULT_BRANCH:-}}"
if [ -z "${default_branch}" ]; then
  echo "::error::Default branch argument is required."
  exit 1
fi

expected_arg="${2:-${EXPECTED_ARG:-${EXPECTED_REPOSITORY:-}}}"
expected_repo="${3:-${EXPECTED_REPOSITORY:-}}"
expected_sha=""

if [[ "${expected_arg}" =~ ^[0-9a-fA-F]{40}$ ]]; then
  expected_sha="${expected_arg}"
elif [ -n "${expected_arg}" ] && [ -z "${expected_repo}" ]; then
  expected_repo="${expected_arg}"
fi

if [ -n "${expected_repo}" ]; then
  origin_url="$(git remote get-url origin 2>/dev/null || true)"
  case "${origin_url}" in
    *"github.com/${expected_repo}"*|*"github.com:${expected_repo}"*)
      ;;
    *)
      echo "::error::Remote origin URL (${origin_url}) does not match expected repository (${expected_repo})."
      exit 1
      ;;
  esac
fi

if [ -n "$(git status --porcelain 2>/dev/null || true)" ]; then
  echo "::error::Working directory has uncommitted or untracked changes."
  exit 1
fi

target_sha="$(git rev-parse HEAD)"

origin_sha="$(git rev-parse --verify "origin/${default_branch}" 2>/dev/null || true)"
if [ -z "${origin_sha}" ]; then
  echo "::error::Could not resolve origin/${default_branch} reference."
  exit 1
fi

if [ "${target_sha}" != "${origin_sha}" ]; then
  echo "::error::Checked out SHA ${target_sha} does not match origin/${default_branch} (${origin_sha})."
  exit 1
fi

if [ -n "${expected_sha}" ] && [ "${target_sha}" != "${expected_sha}" ]; then
  echo "::error::Checked out SHA ${target_sha} does not match expected SHA (${expected_sha})."
  exit 1
fi
