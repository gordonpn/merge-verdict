# Default-branch checkout assertion

Run `bash scripts/assert-default-branch.sh <branch> [<full-sha>|<owner/repo>] [<owner/repo>]`
from the checkout to validate. The branch may instead come from `DEFAULT_BRANCH`;
the second argument defaults to `EXPECTED_ARG`, and the third defaults to
`EXPECTED_REPOSITORY`. A supplied second argument must be a full 40-character
hexadecimal SHA, or an owner/repository slug when no repository was supplied
separately. A repository environment default is still checked alongside an
explicit SHA. Invalid nonempty SHA arguments fail rather than disabling pinning.
An expected repository is required through either positional argument or
`EXPECTED_REPOSITORY`; an invocation that only supplies a branch or SHA fails
because it cannot verify repository identity.

The script requires HEAD to equal the commit stored in
`refs/remotes/origin/<branch>`, rejects tracked or untracked changes even when Git
display settings hide untracked files, and optionally requires the exact supplied
commit. Detached HEAD is allowed. It exits nonzero on invalid inputs, missing
refs, failed Git inspection or a mismatch; it does not modify the checkout.
Superproject index entries are inspected across the entire repository, including
when invoked from a subdirectory. Entries marked assume-unchanged or skip-worktree are rejected
even when their contents are currently clean, so sparse checkouts are unsupported. Dirty
initialized submodules are checked despite ignore settings. Git-ignored files
are outside the untracked-file check; callers must initialize required submodules.
Submodule-internal index flags remain part of the trusted local metadata boundary.

Repository checks accept these exact GitHub remote forms, with optional `.git`:
`https://github.com/owner/repo`, `git@github.com:owner/repo`, and
`ssh://git@github.com/owner/repo`. Embedded paths, prefix-collision repositories,
other hosts, credentials, query strings and trailing path components fail. Raw
origin URLs are not printed in diagnostics, because they may contain credentials.

The caller must fetch the canonical remote-tracking branch immediately before
the assertion, and must supply trusted repository/branch coordinates. The script
does not contact the remote, infer the repository's configured default branch, or
authenticate arbitrary local Git metadata. A stale or caller-forged local ref
cannot prove remote freshness. No production workflow is wired to this script by
this change.

`just test-default-branch` exercises it directly in temporary local repositories;
`shellcheck scripts/assert-default-branch.sh` checks shell syntax and diagnostics.
