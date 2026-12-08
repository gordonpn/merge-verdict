# Quickstart Guide

Onboard a repository to Merge Verdict with two files: a base-branch policy file (`.github/merge-verdict.yml`) and a caller workflow (`.github/workflows/merge-verdict.yml`). Start in advisory mode, verify that the `merge-verdict` check run turns green, and then require `merge-verdict` in branch protection or repository rulesets.

> Note: This guide references the `reusable-merge-verdict.yml` caller workflow tracked in [#315](https://github.com/gordonpn/merge-verdict/issues/315) and tagged prebuilt releases tracked in [#314](https://github.com/gordonpn/merge-verdict/issues/314). The `allowed-workflows` action input from [#313](https://github.com/gordonpn/merge-verdict/issues/313) is already available in `action.yml`.

## Step 1: Add `.github/merge-verdict.yml`

Commit `.github/merge-verdict.yml` to your default branch. Merge Verdict always loads this policy from the protected base branch revision, never from an unmerged PR head.

```yaml
required_checks:
  - "test"
  - "lint"
  - "CodeQL"

required_reviewers:
  - coderabbitai
  - sourcery-ai

allow_advisory_exemptions: true
rate_limit_timeout_minutes: 30

verification:
  require_current_head_sha: true
  require_resolved_threads: true
  require_successful_ci: true
  require_code_evidence: true

# Optional approval defaults (keep providers: [none] during advisory rollout).
approval:
  required_check: merge-verdict
  providers:
    - none
  require_verified_commit: true
```

Common `required_reviewers` IDs: `coderabbitai`, `sourcery-ai`, `chatgpt-codex-connector`, `copilot`, `deepseek-review`, and `pr-agent`. Adjust `required_checks` to match the exact check run names reported on your pull requests. See [Verification Policy](verification-policy.md) for all configuration options, fallback reviewer groups, and path risk tiers.

## Step 2: Add `.github/workflows/merge-verdict.yml`

Create `.github/workflows/merge-verdict.yml` on your default branch to forward PR, review, check, and workflow completion events to `reusable-merge-verdict.yml` ([#315](https://github.com/gordonpn/merge-verdict/issues/315)):

```yaml
name: merge-verdict

on:
  workflow_dispatch:
    inputs:
      pull_request_number:
        description: "Pull request number to evaluate"
        required: true
        type: string
  pull_request_review:
    types: [submitted, edited, dismissed]
  pull_request_review_comment:
    types: [created, edited, deleted]
  issue_comment:
    types: [created, edited, deleted]
  check_run:
    types: [completed]
  workflow_run:
    # Must match the exact workflow `name:` values that run CI or Actions-based reviewers.
    workflows: ["CI", "CodeQL"]
    types: [completed]

permissions:
  contents: read
  pull-requests: read
  checks: write
  actions: read

jobs:
  merge-verdict:
    # Pin to a tagged release commit SHA once prebuilt releases (#314) are published.
    uses: gordonpn/merge-verdict/.github/workflows/reusable-merge-verdict.yml@<release-sha>
    with:
      allowed_workflows: "CI,CodeQL"
      config_path: ".github/merge-verdict.yml"
      fail_fast: false
      pull_request_number: ${{ inputs.pull_request_number }}
```

- **Release pinning**: Replace `<release-sha>` with the full 40-character commit SHA of a tagged `vX.Y.Z` release ([#314](https://github.com/gordonpn/merge-verdict/issues/314)) so runner execution stays immutable and uses the prebuilt `dist/action.js` bundle.
- **Permissions**: Use `pull-requests: read` while `approval.providers` is `none`. Grant `pull-requests: write` only when enabling automated `APPROVE` reviews (`github_copilot` or `github_app`). Keep `actions: read` for `workflow_run` resolution and PR-Agent provenance verification.
- **Direct action usage (`allowed-workflows`)**: If you invoke the composite action directly instead of `reusable-merge-verdict.yml`, pass the comma- or newline-separated `allowed-workflows` input (delivered in [#313](https://github.com/gordonpn/merge-verdict/issues/313)) alongside `github-token`, `config-path`, `fail-fast`, and `pull-request-number`:

```yaml
- name: Run Merge Verdict
  uses: gordonpn/merge-verdict@<release-sha>
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    config-path: .github/merge-verdict.yml
    fail-fast: false
    pull-request-number: ${{ inputs.pull_request_number }}
    allowed-workflows: "CI,CodeQL"
```

## Step 3: Advisory-to-Required Rollout

1. **Run in advisory mode first**: Keep `approval.providers: [none]` and `fail_fast: false`. Merge `.github/merge-verdict.yml` and `.github/workflows/merge-verdict.yml` to your default branch.
2. **Verify a green `merge-verdict` check run**: Open a test PR (or run **Actions -> merge-verdict -> Run workflow** with `pull_request_number`). Confirm that `merge-verdict` posts a check run on the PR head commit and transitions to `completed` with conclusion `success` once CI checks pass, required reviewers finish on the head SHA, and review threads are resolved.
3. **Require `merge-verdict` in branch protection or rulesets**: In repository **Settings -> Branches** (or **Rules -> Rulesets**) for your default branch, enable **Require status checks to pass before merging** and add `merge-verdict` as a required check. See [Deployment Guide](deployment.md) and [ADR 0002](adr/0002-authoritative-status-check-vs-pr-approval.md) for details on enabling optional approval providers (`github_copilot` or `github_app`).

## Troubleshooting

| Symptom / Verdict                       | Cause                                                                                                                                                                                       | Fix                                                                                                                                                                                                                     |
| :-------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SKIPPED_SELF_EVENT` on `workflow_run`  | Triggering workflow name is missing from `allowed_workflows` (reusable workflow) or `allowed-workflows` (action input), or the event came from a self-bot, unlisted bot, or fork PR review. | Add the exact `name:` of your CI or reviewer workflow to both `on.workflow_run.workflows` and `allowed_workflows` / `allowed-workflows`. For fork PRs, refresh via a maintainer `issue_comment` or `workflow_dispatch`. |
| `STALE` or `PENDING` (stale reviewer)   | A required reviewer only evaluated an older commit, or the PR head changed during evaluation.                                                                                               | Wait for or re-trigger the reviewer on the current `pull_request.head.sha`. If a race caused `STALE`, re-run the `merge-verdict` workflow or post a maintainer comment to refresh.                                      |
| `RATE_LIMITED`                          | An external automated reviewer hit its usage quota on the head commit.                                                                                                                      | Wait for the cooldown, or set `allow_advisory_exemptions: true` with `rate_limit_timeout_minutes` (and optional `long_window_rate_limit_timeout_minutes`), or post a head-SHA-pinned maintainer waiver below.           |
| Blocked by rate limit or false positive | Need a one-commit override without weakening base-branch policy.                                                                                                                            | Post a maintainer waiver comment on the PR, then re-run evaluation if needed.                                                                                                                                           |

### Maintainer Waiver Commands

Repository maintainers (`OWNER`, `MEMBER`, or `COLLABORATOR` with a `User` account) can waive a non-`FAILED` reviewer or a non-thread finding for a single 40-character head SHA by posting a PR comment outside code fences, blockquotes, and HTML comments:

```text
/merge-verdict waive reviewer <reviewer-id> sha <40-hex-head-sha> --reason <rationale>
/merge-verdict waive finding <finding-id> sha <40-hex-head-sha> --reason <rationale>
/merge-verdict waive finding <reviewer-id>/<finding-id> sha <40-hex-head-sha> --reason <rationale>
```

Waivers expire automatically when a new commit changes `pull_request.head.sha` and never bypass required CI checks, open GitHub review threads, or execution failures (`FAILED` reviewers / `ERROR`).

## Further Reading

- [Verification Policy](verification-policy.md): Full `.github/merge-verdict.yml` schema, conditions, fallback groups, and waiver rules.
- [Deployment Guide](deployment.md): Staged rollout, fork PR behavior, and optional webhook relay bridge.
- [Security Architecture](security.md): Token permissions, base-branch policy authority, and prompt injection defenses.
