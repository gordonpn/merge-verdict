# Events, Concurrency, and State Management

## 1. Event Ingestion and Platform Coverage

To maintain an up-to-date verification verdict, Merge Verdict must react to changes in pull request code, automated review feedback, conversation threads, and CI checks.

However, GitHub Actions and GitHub Webhooks do not have identical event coverage. This section specifies supported native workflow triggers and the fallback architecture for unsupported events.

### 1.1. Native GitHub Actions Event Triggers

The following events are directly supported by GitHub Actions workflows and will trigger the Merge Verdict verification workflow:

| Lifecycle Event                                  | Workflow Trigger Configuration                                           | Trigger Payload Details                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PR opened, updated, reopened, ready for review   | `pull_request_target: [opened, synchronize, reopened, ready_for_review]` | Runs on the trusted default branch with `checks: write` and evaluates `pull_request.head.sha` via API without executing PR code. Excludes `edited` triggers to prevent DoS amplification; maintainers can re-verify issue-link edits via commit push (`synchronize`) or `workflow_dispatch`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| PR review submitted, edited, dismissed           | `pull_request_review: [submitted, edited, dismissed]`                    | Same-repository refresh path running on the trusted default branch with `checks: write`, evaluating reviewer identity, review state (`APPROVED`, `CHANGES_REQUESTED`), and commit ID via API without reading PR-head code on the runner. Human `submitted` and `edited` reviews require same-author collaborator association (`OWNER`, `MEMBER`, or `COLLABORATOR` on `review.author_association`, `sender.type == 'User'`, `review.user.login == sender.login`), while direct human dismissals (`dismissed`, gated by GitHub write permission) and allowlisted reviewer bots are permitted on same-repository pull requests. Both the workflow gate and engine require a verifiable same-repository head (`pull_request.head.repo.full_name == github.repository`), so fork PRs, `pull_request.head == null`, `pull_request.head.repo == null`, and payloads missing `pull_request` or `repository.full_name` fail closed and are skipped; refresh fork PRs via `pull_request_target`, collaborator `issue_comment`, or `workflow_dispatch` until the trusted relay is available. |
| Inline review comment created, edited, deleted   | `pull_request_review_comment: [created, edited, deleted]`                | Same-repository refresh path running on the trusted default branch with `checks: write` for same-author collaborator comments (`OWNER`, `MEMBER`, or `COLLABORATOR`), evaluating thread comments via API without reading PR-head code on the runner. Both the workflow gate and engine require a verifiable same-repository head (`pull_request.head.repo.full_name == github.repository`), so fork PRs and deleted-head-repo PRs (`pull_request.head.repo == null`) fail closed and are skipped; refresh fork PRs via `pull_request_target`, collaborator `issue_comment`, or `workflow_dispatch` until the trusted relay is available.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| PR conversation comment created, edited, deleted | `issue_comment: [created, edited, deleted]`                              | Captures same-author collaborator comments (`OWNER`, `MEMBER`, or `COLLABORATOR` on `comment.author_association`), while excluding bot-authored and cross-author comments at both the workflow gate and engine.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| External CI check run completed                  | `check_run: [completed]`                                                 | Fires when third-party GitHub Apps (e.g. CodeRabbit, Sourcery) complete a check run; `app.slug == 'github-actions'` completions are gated to avoid duplicating `workflow_run`. GitHub does not run a `check_run` workflow when the check suite was created by GitHub Actions or when that suite's head SHA is already associated with GitHub Actions. Actions-owned producers refresh through `workflow_run`. If an external check finishes and no evaluation starts, dispatch this workflow manually.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| CI workflow completed                            | `workflow_run: [completed]`                                              | Authoritative allow-list (`ci`, `coverage`, `CodeQL`, `DeepSeek Review`, `PR-Agent`) for same-repo Actions workflows; fork `workflow_run.pull_requests` may be empty and refresh on `pull_request_target`, collaborator `issue_comment`, or manual dispatch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Manual or dispatch trigger                       | `workflow_dispatch`                                                      | Enables manual re-verification or bridge-initiated workflow dispatch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Check and workflow completion events with zero or multiple associated PRs are skipped to avoid ambiguous routing. Use `workflow_dispatch` with an explicit PR number for these cases. Fork and comment-triggered reviewer runs with empty PR associations remain tracked in #169.

For `issue_comment`, `issue.pull_request` contains links rather than the PR head repository, so same-author collaborator comments (`OWNER`, `MEMBER`, or `COLLABORATOR` on `comment.author_association`) can refresh both same-repository and fork PRs. Bot-authored comments (including publisher-bot comment edits or deletions) and cross-author comment actions do not trigger automated refreshes; maintainers should trigger `workflow_dispatch` after deleting a bot comment or pushing a new commit. All admitted events execute trusted default-branch code and collect target PR state and protected-base policy through the API without executing or reading PR-head code from disk.

### 1.2. The Thread-Resolution Gap: `pull_request_review_thread`

**Verified Platform Limitation**: GitHub Webhooks includes a `pull_request_review_thread` event (with actions `resolved` and `unresolved`), which fires whenever a developer or bot clicks "Resolve conversation" or "Unresolve conversation" on an inline comment thread.

However, **GitHub Actions does not support `pull_request_review_thread` as an `on:` workflow trigger**. If included in a workflow YAML, GitHub Actions will fail to parse or ignore the event.

#### Architectural Solutions for Thread Resolution

Merge Verdict addresses this platform constraint using a tiered strategy:

1. **Standard In-Band Triggers (Default)**: In typical workflows, resolving a review thread is accompanied by a code commit (which fires `pull_request_target: synchronize`) or an explanatory comment (which fires `pull_request_review_comment: created`). These native triggers execute Merge Verdict without additional infrastructure.
2. **Optional Edge Webhook Bridge (High-Fidelity Mode)**: For repositories requiring instant re-evaluation upon zero-comment thread resolution:
   - A lightweight, stateless serverless worker (such as a Cloudflare Worker) is registered as a GitHub App webhook endpoint.
   - The worker verifies the GitHub webhook signature (`X-Hub-Signature-256`).
   - When a `pull_request_review_thread` event is received, the worker calls the GitHub API (`POST /repos/{owner}/{repo}/actions/workflows/merge-verdict.yml/dispatches`) with the target PR number.
   - The worker performs no business logic or state storage; it functions strictly as an event forwarding relay.

## 2. Concurrency Control and Event Storms

Automated code reviewers often emit multiple comments and check updates in rapid bursts. For example, a single reviewer run might generate 10 inline comments and a summary comment within 30 seconds.

Without concurrency protection, this generates 11 concurrent workflow executions, wasting Actions minutes and causing database/API race conditions.

### 2.1. Actions Concurrency Groups

Merge Verdict serializes evaluations per pull request in a job-level concurrency group:

```yaml
jobs:
  evaluate:
    concurrency:
      group: merge-verdict-${{ inputs.pull_request_number || github.event.pull_request.number || (github.event.issue.pull_request != null && github.event.issue.number != null && github.event.issue.number) || (github.event.check_run.name != 'merge-verdict' && github.event.check_run.name != 'runner / merge-verdict' && (github.event.check_run.app == null || github.event.check_run.app.slug == null || (github.event.check_run.app.slug != 'github-actions' && github.event.check_run.app.slug != 'GitHub-Actions' && github.event.check_run.app.slug != 'merge-verdict')) && (github.event.sender.type != 'Bot' || (github.event.check_run.app != null && github.event.check_run.app.slug != null && github.event.check_run.app.slug != '')) && github.event.check_run.pull_requests != null && github.event.check_run.pull_requests[0] != null && github.event.check_run.pull_requests[0].number != null && github.event.check_run.pull_requests[1] == null && github.event.check_run.pull_requests[0].number) || (github.event.workflow_run.head_repository.full_name == github.repository && contains(fromJSON('["ci", "coverage", "CodeQL", "DeepSeek Review", "PR-Agent"]'), github.event.workflow_run.name) && github.event.workflow_run.pull_requests != null && github.event.workflow_run.pull_requests[0] != null && github.event.workflow_run.pull_requests[0].number != null && github.event.workflow_run.pull_requests[1] == null && github.event.workflow_run.pull_requests[0].number) || github.run_id }}
      cancel-in-progress: false
```

**Behavior and Invariants**:

- Workflows are isolated per pull request number. The published check is still keyed by head SHA (`merge-verdict:<head SHA>` in `src/publisher/checks-api.ts`). Two open pull requests that share a head SHA can overwrite that check. See #277.
- Concurrency invariant: for a given pull request, at most one evaluation publishes at a time; new events queue rather than cancelling active runs.
- Trust boundary invariant: `pull_request_target` with `checks: write` strictly checks out and executes base-branch code only. Branch protection on the repository default branch is strictly required for this trust invariant to hold.
- The concurrency group expression guards array indexes (`check_run.pull_requests[0] != null`, `check_run.pull_requests[1] == null`, `workflow_run.pull_requests[0] != null`, and `workflow_run.pull_requests[1] == null`), `workflow_run` allow-list and same-repository checks, self/`github-actions`/`merge-verdict` and unattributed-bot `check_run` checks, and issue links (`issue.pull_request != null`) so ineligible completion events, empty arrays, multiple PRs, and non-PR issue comments fall back to `github.run_id` without displacing a PR concurrency slot. Fork `pull_request_review` and `pull_request_review_comment` events are dropped by `jobs.evaluate.if` before they publish. The concurrency group does not repeat that same-repository predicate.
- Events rejected by `jobs.evaluate.if` (bot actors, non-PR comments, self checks, non-allow-listed workflow runs, and empty or multi-PR runs) skip without publishing checks. Section 3.2 rejects a snapshot that changed before the preflight read. A mutation after that read and before the check write can still publish.
- During the advisory rollout (`cancel-in-progress: false`), incoming eligible events queue behind any active run for the same PR so a pending run can evaluate once the active check publication finishes without mid-publication cancellation. GitHub keeps at most one active and one pending job per group; newer pending jobs replace older pending jobs, and execution order is not guaranteed. Active cancellation (`cancel-in-progress: true`) requires live cancellation recovery validation first.
- High-velocity queue displacement: Under GitHub Actions concurrency limits (`cancel-in-progress: false`), GitHub maintains at most one active and one pending queued run per concurrency group. During rapid bursts of events, subsequent queued runs displace the pending slot. Each run collects live pull request state when it starts. The section 3.2 preflight does not cover a mutation that arrives after that read and before the check write. Closing that gap remains part of #14. Maintainers can also trigger an immediate evaluation via `workflow_dispatch` if needed.
- Runtime base checkout assertion: Under `pull_request_target`, the workflow asserts that `git rev-parse HEAD` matches `origin/${{ github.event.repository.default_branch }}` via `scripts/assert-default-branch.sh` before building or executing action code, ensuring untrusted PR branch code is never executed.
- The `merge_group` event trigger is omitted because Merge Verdict operates as an authoritative status check directly on pull requests before merge; merge queue evaluation is deferred.

### 2.2. Self-Triggering Loop Prevention

Because Merge Verdict publishes status checks, check runs, and PR review submissions, it can inadvertently trigger its own workflows if events are not strictly filtered.

**Mandatory Guard Rules**:

1. **Actor Filtering**: Workflows ignore self-bot actors on interactive events, while allowing workflow and check completion triggers to evaluate. The YAML `if` filter excludes publisher self-bots (`merge-verdict`, `merge-verdict[bot]`, `github-actions`, `github-actions[bot]`, `dependabot`, `dependabot[bot]`) on interactive events, restricts `pull_request_review` and `pull_request_review_comment` to same-repository PRs, requires same-author collaborator association on human non-dismissal `pull_request_review` events (`review.author_association` in `OWNER`, `MEMBER`, or `COLLABORATOR`, `review.user.login == sender.login`), and filters `issue_comment` and `pull_request_review_comment` to same-author collaborator comments. Third-party GitHub App reviews (such as CodeRabbit, Copilot, or Sourcery) on same-repository PRs pass through the workflow gate under `pull_request_review` and are verified by `ALLOWED_REVIEWER_BOTS` in `isSelfTriggeredEvent`. GitHub Actions-based automated reviewers (such as PR-Agent or DeepSeek Review) execute under `github-actions[bot]` and evaluate upon workflow completion via `workflow_run: [completed]`, avoiding interactive review loops while guaranteeing prompt re-evaluation. Automated bot comments are strictly rejected at both the workflow gate and the engine:

   ```yaml
   if: |
     (github.event_name == 'workflow_run' || github.event_name == 'check_run' ||
       (github.actor != 'merge-verdict[bot]' &&
        github.actor != 'merge-verdict' &&
        github.actor != 'github-actions[bot]' &&
        github.actor != 'github-actions' &&
        github.actor != 'dependabot[bot]' &&
        github.actor != 'dependabot'))
   ```
2. **Review Self-Exclusion**: When processing same-repository review events (`pull_request_review`), the engine checks `review.user.login`. If the review was authored by the active Merge Verdict bot identity, processing terminates immediately with exit code 0. Allowlisted third-party reviewer bots (`ALLOWED_REVIEWER_BOTS`) are intentionally accepted on `submitted` and `edited` review events on same-repository pull requests (with the YAML allowlist branch requiring `github.event.action != 'dismissed'` and allowlisted bot actors/senders) so updated review bodies refresh verdicts promptly. Human `submitted` and `edited` reviews require same-author collaborator association (`OWNER`, `MEMBER`, or `COLLABORATOR` on `review.author_association`, `sender.type === 'User'`, `review.user.login === sender.login`). All `pull_request_review` `dismissed` events (whether dismissing a bot review or human review) require both the workflow gate and engine to verify a human sender (`sender.type === 'User'` alongside non-bot actor and sender identities, on top of GitHub's repository write-permission check), while unlisted bot actors or unlisted bot senders remain excluded on non-dismissal events. Both the workflow gate and `isSelfTriggeredEvent` require a verifiable same-repository head (`pull_request.head.repo.full_name == github.repository`), so fork PRs and deleted-head-repo PRs (`pull_request == null`, `pull_request.head == null`, `pull_request.head.repo == null`, or missing `repository.full_name`) fail closed and are skipped; refresh fork pull requests via `pull_request_target`, same-author collaborator `issue_comment`, or `workflow_dispatch`.
3. **Status Check Name Exclusion and Actions check_run Bypass**: When responding to `check_run` events, both the engine (`isSelfTriggeredEvent` and `extractPullRequestNumber`), the concurrency group, and the workflow `if` gate ignore check runs named `merge-verdict` or `runner / merge-verdict`, any check run from the GitHub Actions app, any check run from the `merge-verdict` app, and any unattributed bot-triggered `check_run` event (`sender.type == 'Bot'` with missing or empty `app.slug`). The engine compares `app.slug` case-insensitively. The workflow gate matches the published spellings `github-actions` and `GitHub-Actions` (plus `merge-verdict`) directly to document both published app-slug spellings explicitly. Bypassing `github-actions` check runs prevents redundant processing and event loops; Actions workflows refresh exclusively through authoritative `workflow_run: [completed]` triggers. Installed third-party GitHub Apps with `checks: write` (`app.slug` non-empty and not `github-actions` or `merge-verdict`) are admitted to trigger `check_run: [completed]` evaluations even when the bot sender login differs from `app.slug`. The engine enforces `ALLOWED_WORKFLOW_RUN_NAMES` (`ci`, `coverage`, `CodeQL`, `DeepSeek Review`, `PR-Agent`) using exact case-sensitive matching on `workflow_run` events alongside the workflow trigger allow-list, preventing self-triggering or duplicate runs. Furthermore, both the workflow gate and engine strictly require `workflow_run.head_repository.full_name == github.repository` to prevent external forks from spoofing producer workflow names. The `CodeQL` entry uses the registered default-setup workflow name, but completion refresh from GitHub dynamic default setup still requires live validation in #74; use manual dispatch when needed. Adding a new Actions workflow that should refresh verdicts requires the workflow's exact name in every allow-list: (1) `on.workflow_run.workflows` in `.github/workflows/merge-verdict.yml`, (2) the `contains(fromJSON(...), github.event.workflow_run.name)` allow-list in `jobs.evaluate.if`, (3) the same `contains(fromJSON(...))` allow-list inside `jobs.evaluate.concurrency.group`, (4) `ALLOWED_WORKFLOW_RUN_NAMES` in `src/action/index.ts`, and (5) the producer names asserted by `tests/action/workflow.test.ts`. `ALLOWED_WORKFLOW_RUN_NAMES` matches case-sensitively. GitHub Actions `contains()` compares case-insensitively, so a different casing can pass the YAML gate and still be rejected by the engine. Use the engine spelling.
4. **Comment Self-Exclusion and Collaborator Refreshes**: When processing conversation or inline comment events (`issue_comment`, `pull_request_review_comment`), both the workflow gate and the engine reject bot-authored comments, non-collaborator comments, and cross-author comment actions (including edits or deletions of bot comments). Only same-author human collaborator comments (`sender.type === 'User'`, `comment.user.login === sender.login`, and `OWNER`, `MEMBER`, or `COLLABORATOR` on `comment.author_association`) trigger automatic re-evaluation. For `pull_request_review_comment`, both the workflow gate and `isSelfTriggeredEvent` require a verifiable same-repository head (`pull_request.head.repo.full_name == github.repository`), skipping fork PRs and deleted-head-repo PRs (`pull_request.head.repo == null`), whereas same-author collaborator `issue_comment` refreshes both same-repository and fork pull requests. Because `comment.author_association` is server-computed by GitHub on webhook delivery and applies strictly to the comment author, requiring same-author identity prevents unverified cross-author comment deletions from bypassing authorization; maintainers can use `workflow_dispatch` for manual refresh after deleting a bot comment.

## 3. Snapshot Consistency and Race Condition Handling

A passing status check or approval review is valid only if the PR state remains unchanged throughout the evaluation window. If a developer pushes a new commit while Merge Verdict is computing its policy, publishing a success verdict would approve code that was never analyzed.

### 3.1. Verification Snapshot Definition

At invocation start (T0), the engine captures a **Verification Snapshot** comprising:

- Target repository and PR number.
- Authoritative PR head commit SHA (`head_sha`).
- Total review thread count and array of thread records including thread IDs, boolean `isResolved` values, and per-comment identifiers, `updated_at` timestamps, and body digests.
- Array of top-level PR conversation comments with their comment IDs, `updated_at` timestamps, and body digests.
- Array of review submissions with their review IDs, states, associated commit SHAs, `submitted_at` timestamps, and body digests.
- Array of required check runs with their completed conclusions.

From this snapshot, the engine computes a deterministic **State Fingerprint**:

```text
state_fingerprint = SHA256(head_sha + ":" + sorted_threads_and_comments + ":" + sorted_issue_comments + ":" + sorted_reviews + ":" + sorted_checks)
```

### 3.2. Pre-Publication Freshness Check

Immediately prior to publishing the status check or submitting the `APPROVE` review (T1):

1. The engine re-queries the GitHub API to recompute the complete state fingerprint (including `pull_request.head.sha`, thread resolution states, review submissions, and mutable thread or top-level comment IDs, update timestamps, and body digests).
2. If `current_head_sha !== snapshot.head_sha` or `current_state_fingerprint !== snapshot.state_fingerprint`:
   - A race condition occurred (new commit pushed, thread state mutated, or comment added/edited).
   - The engine routes the evaluation to `STALE` (`CheckNewerOwner`) rather than proceeding to `Approved`.

This read is a preflight. `publishCheckRun` compares the fingerprint, then lists existing check runs and writes the result without a second fingerprint comparison (`src/publisher/checks-api.ts`). A review or comment that arrives after the read and before the write can still publish the earlier `PASS`. The check reports changes observed before the read.

### 3.3. Fast Invalidation Path vs. Evaluation Path

Fast invalidation is a design target. The current runner does not mark an existing check `in_progress` before snapshot collection.

1. **Current evaluation**: A relevant event starts the workflow. The runner collects the snapshot and publishes after policy evaluation. A previous `PASS` on that head can remain visible for the whole run.
2. **Design target**: On a commit push, review comment, or thread change, set the existing `merge-verdict` check to `in_progress` or a non-passing conclusion before analysis. That would stop an earlier success from satisfying branch protection during the evaluation window.
3. **Execution**: Data collection, normalization, deterministic verification, and optional semantic analysis follow the snapshot. Publication uses the preflight in section 3.2.

### 3.4. Race Window Mitigation and Defense in Depth

The current runner does not invalidate the check before evaluation, so the race window is the whole run. A previous `PASS` can remain visible until publication.

The platform mitigation that exists today:

- Repositories should enable GitHub's native **Require conversation resolution before merging** branch protection rule.
- If a reviewer adds a blocking comment or unresolves a thread, and conversation resolution is required, GitHub locks the merge button without waiting for Merge Verdict to publish.
- Merge Verdict acts as the automated reconciler that verifies all conditions, while native conversation resolution serves as the instantaneous hardware lock.

### 3.5. Synthetic Merge Commits and Merge Queues

Merge queue execution is not implemented by the current workflow. The following describes the required integration before adopting GitHub Merge Queues:

- GitHub evaluates pull requests by generating a synthetic test-merge commit (`refs/pull/{number}/merge` or temporary queue ref) combining the PR branch with current `main`.
- Workflows triggered by `merge_group` evaluate this synthetic merge commit SHA rather than the PR branch head SHA.
- The integration must bind snapshot verification and status publication to the synthetic merge group SHA rather than the PR head SHA. Adding a trigger alone does not provide this contract.

## 4. State Transitions and Verdict Lifecycle

The diagram below outlines the implemented verdict lifecycle. It does not include pre-collection invalidation.

```mermaid
stateDiagram-v2
    [*] --> Evaluating: Eligible trigger starts collection

    Evaluating --> Pending: Required CI running or reviewer incomplete
    Evaluating --> Failing: Check failed or blocking thread unresolved
    Evaluating --> Stale: PR head mutated during run
    Evaluating --> Error: GitHub API error or network failure
    Evaluating --> Passing: All 8 policy conditions satisfied

    Pending --> PostCheckPending: Maintain check run (in_progress)
    Failing --> PostCheckFailure: Update check run (failure)
    Error --> PostCheckError: Update check run (failure)
    Stale --> CheckNewerOwner: Re-read current check owner
    CheckNewerOwner --> DiscardRun: Newer owner is in_progress or blocking
    CheckNewerOwner --> PostCheckStale: Publish blocking conclusion

    Passing --> PreFlightVerify: Check head SHA and fingerprint freshness
    PreFlightVerify --> Stale: Head SHA or review fingerprint changed
    PreFlightVerify --> Approved: Snapshot confirmed identical

    Approved --> PostCheckSuccess: Update check run (success)
    PostCheckSuccess --> SubmitPRApproval: Submit PR Review (APPROVE) if eligible

    PostCheckPending --> [*]
    PostCheckFailure --> [*]
    PostCheckError --> [*]
    PostCheckStale --> [*]
    DiscardRun --> [*]
    SubmitPRApproval --> [*]
```

## 5. Invalidation and Recovery from Partial Failures

### 5.1. Handling Post-Approval Invalidation

If Merge Verdict previously submitted an `APPROVE` review on commit `SHA-A`, and subsequent events occur on the PR:

- **New Commit Pushed (`SHA-B`)**:
  - `SHA-B` has no `merge-verdict` check until an evaluation publishes one. A previous `PASS` on `SHA-A` stays on `SHA-A`. The runner does not create an `in_progress` check before collection.
  - If the repository dismisses stale pull request approvals when new commits are pushed, GitHub dismisses the approval.
  - When the published verdict is not `PASS`, the publisher dismisses installation-owned `APPROVE` reviews. The default message is "Dismissed Merge Verdict approval because verification criteria are no longer satisfied."
- **Thread Reopened or Blocking Comment Added on Same Commit**:
  - An eligible comment, review, or manual dispatch re-evaluates and publishes. Resolving or unresolving a thread without one of those events does not start the workflow.
  - The check on `SHA-A` changes only when that publication runs. A previous `PASS` can remain visible until then.
  - A non-`PASS` verdict dismisses installation-owned approvals with the same default message.

### 5.2. Partial Failure Recovery

If the authoritative check run publication succeeds via the Checks API (`POST /repos/{owner}/{repo}/check-runs` with `status` and `conclusion` fields) but the subsequent PR review approval submission fails (e.g. temporary secondary rate limit or GitHub review API error):

1. The engine records a non-fatal error log.
2. Because the required status check `merge-verdict` is the authoritative gating mechanism under branch protection, merging remains protected.
3. The workflow exits with exit code 1, which causes GitHub Actions to flag the run as failed, allowing standard retry mechanics to re-attempt approval submission.
