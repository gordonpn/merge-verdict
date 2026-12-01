#!/usr/bin/env bash
set -euo pipefail

default_branch="${1:-${DEFAULT_BRANCH:-}}"
if [ -z "${default_branch}" ]; then
  echo "::error::Default branch argument is required."
  exit 1
fi
if ! git check-ref-format "refs/heads/${default_branch}"; then
  echo "::error::Default branch must be a valid branch name."
  exit 1
fi

expected_arg="${2:-${EXPECTED_ARG:-}}"
expected_repo="${3:-${EXPECTED_REPOSITORY:-}}"
expected_sha=""

if [[ "${expected_arg}" =~ ^[0-9a-fA-F]{40}$ ]]; then
  expected_sha="$(printf '%s' "${expected_arg}" | tr '[:upper:]' '[:lower:]')"
elif [ -n "${expected_arg}" ] && [ -z "${expected_repo}" ]; then
  if [[ ! "${expected_arg}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
    echo "::error::Expected SHA must be 40 hex characters, or supply an owner/repository slug."
    exit 1
  fi
  expected_repo="${expected_arg}"
elif [ -n "${expected_arg}" ]; then
  echo "::error::Expected SHA must be 40 hex characters."
  exit 1
fi

if [ -z "${expected_repo}" ]; then
  echo "::error::Expected repository is required."
  exit 1
fi
if [[ ! "${expected_repo}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "::error::Expected repository must be an owner/repository slug."
  exit 1
fi
if ! origin_url="$(git remote get-url origin 2>/dev/null)"; then
  echo "::error::Could not read the origin remote URL."
  exit 1
fi
case "${origin_url}" in
  "https://github.com/${expected_repo}"|"https://github.com/${expected_repo}.git"|\
  "git@github.com:${expected_repo}"|"git@github.com:${expected_repo}.git"|\
  "ssh://git@github.com/${expected_repo}"|"ssh://git@github.com/${expected_repo}.git")
    ;;
  *)
    echo "::error::Remote origin URL does not match expected repository (${expected_repo})."
    exit 1
    ;;
esac

if ! working_tree="$(git status --porcelain --untracked-files=all --ignore-submodules=none)"; then
  echo "::error::Could not inspect working directory."
  exit 1
fi
if [ -n "${working_tree}" ]; then
  echo "::error::Working directory has uncommitted or untracked changes."
  exit 1
fi

if ! index_entries="$(git ls-files -v -- ':/')"; then
  echo "::error::Could not inspect the index for hidden flags."
  exit 1
fi
if printf '%s\n' "${index_entries}" | LC_ALL=C grep '^[a-zS]' >/dev/null; then
  echo "::error::Working directory has tracked files hidden by index flags."
  exit 1
fi

if ! target_sha="$(git rev-parse --verify 'HEAD^{commit}' 2>/dev/null)"; then
  echo "::error::Could not resolve HEAD to a commit."
  exit 1
fi

if ! origin_sha="$(git rev-parse --verify "refs/remotes/origin/${default_branch}^{commit}" 2>/dev/null)"; then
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
