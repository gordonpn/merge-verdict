# Quickstart Guide

Onboard a repository to Merge Verdict with two files: a base-branch policy file (`.github/merge-verdict.yml`) and a caller workflow (`.github/workflows/merge-verdict.yml`). Start in advisory mode, verify that the `merge-verdict` check run turns green, and then require `merge-verdict` in branch protection or repository rulesets.

> Note: The `allowed-workflows` action input from [#313](https://github.com/gordonpn/merge-verdict/issues/313) is already merged in `action.yml`. Both workflow templates below pin to a tagged `vX.Y.Z` release commit SHA containing prebuilt `dist/action.js` (tracked in [#314](https://github.com/gordonpn/merge-verdict/issues/314)); Option A additionally requires `reusable-merge-verdict.yml` (tracked in [#315](https://github.com/gordonpn/merge-verdict/issues/315)).

## Step 1: Add `.github/merge-verdict.yml`

Commit `.github/merge-verdict.yml` to your default branch. Merge Verdict always loads this policy from the protected base branch revision, never from an unmerged PR head.

```yaml
required_checks:
  - "test"
  - "lint"
  - "CodeQL"

# List only the automated reviewers enabled in your repository; any missing
# reviewer leaves the merge-verdict check in PENDING.
required_reviewers:
  - coderabbitai

allow_advisory_exemptions: true
rate_limit_timeout_minutes: 30

verification:
  require_current_head_sha: true
  require_resolved_threads: true
  require_successful_ci: true
  # Keep false for standalone GitHub Action usage unless a custom runtime
  # integration supplies codeEvidenceSatisfied; otherwise checks stay PENDING.
  require_code_evidence: false

# Advisory rollout default. Once verified, configure github_copilot or github_app
# for mandatory endorsement (reserving none for human-review-only risk tiers).
approval:
  required_check: merge-verdict
  providers:
    - none
  require_verified_commit: true
```

Common `required_reviewers` IDs: `coderabbitai`, `sourcery-ai`, `chatgpt-codex-connector`, `copilot`, `deepseek-review`, and `pr-agent`. Include only reviewers that actually run on your PRs, and adjust `required_checks` to match the exact check run names reported on your pull requests. See [Verification Policy](verification-policy.md) for all configuration options, fallback reviewer groups, and path risk tiers.

## Step 2: Add `.github/workflows/merge-verdict.yml`

Create `.github/workflows/merge-verdict.yml` on your default branch so PR commits, reviews, comments, check runs, and CI workflow completions start a new evaluation of the PR head. A prior passing verdict stays visible until that evaluation publishes its result.

### Option A: Reusable Workflow Caller (recommended once `#314` / `#315` are released)

```yaml
name: merge-verdict

on:
  workflow_dispatch:
    inputs:
      pull_request_number:
        description: "Pull request number to evaluate"
        required: true
        type: string
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, edited]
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
  statuses: read
  issues: read
  actions: read

concurrency:
  group: merge-verdict-${{ github.event.pull_request.head.sha || github.event.check_run.head_sha || github.event.workflow_run.head_sha || github.run_id }}
  cancel-in-progress: false

jobs:
  merge-verdict-caller:
    # Replace <release-sha> with the 40-char commit SHA of an available release tag (#314).
    # Reusable workflow also serializes its evaluate job per resolved head SHA via concurrency group.
    uses: gordonpn/merge-verdict/.github/workflows/reusable-merge-verdict.yml@<release-sha>
    with:
      allowed_workflows: "CI,CodeQL"
      config_path: ".github/merge-verdict.yml"
      fail_fast: false
      runtime_ref: <release-sha>
      pull_request_number: ${{ (github.event_name == 'workflow_dispatch' && inputs.pull_request_number) || '' }}
```

The reusable workflow publishes in-progress and setup-failure checks under `approval.required_check` from the base revision of `config_path`. It does not use the `check_name` input. An omitted `required_check` publishes as `merge-verdict`.

### Option B: Direct Action Caller (single-job alternative)

To invoke the composite action directly in a single job without `reusable-merge-verdict.yml`, pin `gordonpn/merge-verdict@<release-sha>` to the full 40-character commit SHA of a tagged `vX.Y.Z` release ([#314](https://github.com/gordonpn/merge-verdict/issues/314)):

```yaml
name: merge-verdict

on:
  workflow_dispatch:
    inputs:
      pull_request_number:
        description: "Pull request number to evaluate"
        required: true
        type: string
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, edited]
  pull_request_review:
    types: [submitted, edited, dismissed]
  pull_request_review_comment:
    types: [created, edited, deleted]
  issue_comment:
    types: [created, edited, deleted]
  check_run:
    types: [completed]
  workflow_run:
    workflows: ["CI", "CodeQL"]
    types: [completed]

permissions:
  contents: read
  pull-requests: read
  checks: write
  statuses: read
  issues: read
  actions: read

concurrency:
  group: merge-verdict-${{ github.event.pull_request.head.sha || github.event.check_run.head_sha || github.event.workflow_run.head_sha || github.run_id }}
  cancel-in-progress: false

jobs:
  merge-verdict-runner:
    name: runner / merge-verdict
    if: >-
      (github.event_name != 'workflow_run' ||
       (github.event.workflow_run.pull_requests != null &&
        github.event.workflow_run.pull_requests[0] != null)) &&
      (github.event_name != 'check_run' ||
       (github.event.check_run.pull_requests != null &&
        github.event.check_run.pull_requests[0] != null)) &&
      (github.event_name != 'issue_comment' ||
       github.event.issue.pull_request != null)
    runs-on: ubuntu-latest
    steps:
      - name: Set up Node.js
        uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7
        with:
          node-version: 24.11.0

      - name: Run Merge Verdict
        # Replace <release-sha> with the full 40-char commit SHA of an available release tag (#314).
        uses: gordonpn/merge-verdict@<release-sha>
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          config-path: .github/merge-verdict.yml
          fail-fast: false
          pull-request-number: ${{ (github.event_name == 'workflow_dispatch' && inputs.pull_request_number) || '' }}
          allowed-workflows: "CI,CodeQL"
```

- **Pinning, concurrency, and non-PR filtering**: Always pin Merge Verdict references to a full 40-character commit SHA (`<release-sha>`). Leaving `pull_request_number` empty on non-`workflow_dispatch` events lets `runAction` resolve the PR automatically from the triggering event payload. The job-level `if:` condition skips non-PR `workflow_run`, `check_run`, and plain issue comment events, while `concurrency:` prevents overlapping runs from publishing out-of-order checks. Note that using a distinct job name (`runner / merge-verdict`) keeps the GitHub Actions job check separate from the `merge-verdict` gate check published via Checks API.
- **Event limits and skipped comment events**: Bot-authored `issue_comment` and `pull_request_review_comment` events are skipped and do not re-evaluate the PR, and resolving or unresolving a GitHub review thread does not trigger GitHub Actions workflows. The previous `merge-verdict` check on the head SHA stays visible until a collaborator (`OWNER`, `MEMBER`, or `COLLABORATOR`) posts a comment, manually runs `workflow_dispatch`, or triggers a refresh via the optional webhook relay ([Deployment Guide](deployment.md)).
- **Permissions and fork PRs**: Declare least-privilege `GITHUB_TOKEN` permissions (`contents: read`, `pull-requests: read`, `checks: write`, `statuses: read`, `issues: read`, `actions: read`). Grant `pull-requests: write` (or supply a dedicated App token) only when enabling automated `APPROVE` reviews (`github_copilot` or `github_app`). For PRs from external forks, `pull_request` receives a read-only token, so refresh verdicts via a maintainer `issue_comment`, `workflow_dispatch`, or the optional webhook relay ([Deployment Guide](deployment.md)).

## Step 3: Advisory-to-Required Rollout

1. **Run in advisory mode first**: Keep `approval.providers: [none]` and `fail_fast: false` during initial onboarding validation. Merge `.github/merge-verdict.yml` and `.github/workflows/merge-verdict.yml` to your default branch.
2. **Verify a green `merge-verdict` check run**: Open a test PR (or run **Actions -> merge-verdict -> Run workflow** with `pull_request_number`). Confirm that `merge-verdict` posts an in-progress check when commits or reviews arrive and transitions to `completed` with conclusion `success` once CI checks pass, configured reviewers finish on the head SHA, and review threads are resolved. Because resolving a GitHub review thread does not emit an Actions webhook event on its own, post a PR comment, trigger **workflow_dispatch**, or configure the optional webhook bridge ([Deployment Guide](deployment.md)) if the final thread is resolved after CI and reviewers complete.
3. **Require `merge-verdict`, verify its publisher identity, and require conversation resolution**: In repository **Settings -> Branches** (or **Rules -> Rulesets**) for your default branch:
   - Enable **Require status checks to pass before merging**, add `merge-verdict` as a required check, and explicitly select/validate the intended source App (GitHub Actions or your dedicated Merge Verdict App) so an unintended same-named check cannot satisfy the gate.
   - Enable **Require conversation resolution before merging** as an independent platform-level safeguard against evaluation races.
4. **Enable automated endorsement when ready**: Setting `approval.providers` to `github_copilot` or `github_app` in `.github/merge-verdict.yml` does **not** emit formal PR approvals through the caller templates above by itself; separate approval-provider runtime and token integration ([#307](https://github.com/gordonpn/merge-verdict/issues/307) and [Approval Providers](approval-providers.md)) is required while advisory check gating remains active (`none` is intended only for advisory rollout or explicitly human-reviewed risk tiers). See [Approval Providers](approval-providers.md), [Deployment Guide](deployment.md), and [ADR 0002](adr/0002-authoritative-status-check-vs-pr-approval.md).

## Troubleshooting

| Symptom / Verdict                       | Cause                                                                                                                                                                                       | Fix                                                                                                                                                                                                                                 |
| :-------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Check missing or stuck on a fork PR     | `pull_request` workflows for external forks receive a read-only `GITHUB_TOKEN` and cannot publish the `merge-verdict` check.                                                                | After each new commit on a fork PR, refresh the verdict via a collaborator `issue_comment`, manual `workflow_dispatch`, or the optional webhook relay ([Deployment Guide](deployment.md)).                                          |
| `SKIPPED_SELF_EVENT` on `workflow_run`  | Triggering workflow name is missing from `allowed_workflows` (reusable workflow) or `allowed-workflows` (action input), or the event came from a self-bot, unlisted bot, or fork PR review. | Add the exact `name:` of your CI or reviewer workflow to both `on.workflow_run.workflows` and `allowed_workflows` / `allowed-workflows`. For fork PRs, refresh via a maintainer `issue_comment` or `workflow_dispatch`.             |
| `STALE` or `PENDING` (stale reviewer)   | A required reviewer only evaluated an older commit, or the PR head changed during evaluation.                                                                                               | Wait for or re-trigger the reviewer on the current `pull_request.head.sha`. If a race caused `STALE`, re-run the `merge-verdict` workflow or post a maintainer comment to refresh.                                                  |
| `RATE_LIMITED`                          | An external automated reviewer hit its usage quota on the head commit.                                                                                                                      | Configure `allow_advisory_exemptions: true` with `rate_limit_timeout_minutes` (plus optional `long_window_rate_limit_timeout_minutes`) and trigger a fresh evaluation once the cooldown expires, or post a maintainer waiver below. |
| Blocked by rate limit or false positive | Need a one-commit override without weakening base-branch policy.                                                                                                                            | Post a maintainer waiver comment on the PR, then re-run evaluation if needed.                                                                                                                                                       |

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
