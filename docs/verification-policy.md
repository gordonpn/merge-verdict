# Merge Verdict Verification Policy Specification

## 1. Overview and Core Philosophy

Merge Verdict enforces an evidence-based verification policy before granting pull request approval.

The system does not claim to mathematically prove that code is bug-free. Rather, it guarantees **review reconciliation** and **verification-policy satisfaction**: confirming that all configured automated checks have succeeded, all required reviewers have completed evaluation of the current commit, and no unaddressed blocking concerns remain in the pull request review record.

As established in [ADR 0002: Authoritative Required Status Check vs. Formal PR Approval](adr/0002-authoritative-status-check-vs-pr-approval.md), Merge Verdict designates the **required status check (Checks API check run named `merge-verdict`) as the authoritative merge gate**, paired with the **formal GitHub PR review approval (`APPROVE`) as the review endorsement output**. A required check communicates _what_ was verified, against _which_ commit, using _what_ evidence. An approval records _who_ endorsed the changes.

## 2. Critical Semantic Limitations and Semantic Staleness

It is essential to document what deterministic verification can and cannot guarantee. The engine enforces the following epistemic boundaries:

1. **A Resolved Thread Is Not Proof of a Fix**: A developer or bot marking a GitHub review thread as "resolved" indicates only that the conversation thread was closed. It does not prove the underlying defect was eliminated.
2. **An Outdated Comment Is Not Automatically Resolved**: When a new commit is pushed, GitHub marks comments on modified lines as "outdated". Outdated simply means the diff lines shifted; the logical defect may still persist in the new commit.
3. **Developer Affirmation Is Not Proof**: An author replying "fixed", "done", or "addressed" is conversational evidence, not cryptographic or behavioral proof.
4. **Passing Tests Do Not Prove Finding Resolution**: A unit test suite passing proves only that existing test assertions pass. Unless a specific regression test was added covering the reported issue, passing CI does not imply review findings were addressed.
5. **Reviewer Acknowledgements Are Evidence, Not Infallibility**: Automated reviewer updates (such as Sourcery appending `Addressed in [commit]`) are heuristic evidence, not proof that a defect was fixed. For Sourcery review threads, an explicit resolution by the repository-owner login may bypass ancestry matching, allowing an owner to accept a resolution after a rebase. This compares GitHub's resolver login with the owner segment of trusted base-repository coordinates; it does not query collaborator permissions or grant the exception to every maintainer. Missing or malformed coordinates, including an empty repository name, disable the owner exception. Explicit resolution by Sourcery (`sourcery-ai` or `sourcery-ai[bot]`) is accepted when no `Addressed in <sha>` or `Resolved in <sha>` acknowledgement claim is present on the thread. Whenever a trusted `Addressed in <sha>` or `Resolved in <sha>` acknowledgement claim from Sourcery or the repository owner is present, the latest acknowledged SHA must match exactly one head or ancestor commit unless explicitly resolved by the repository owner; an acknowledgement from any other commenter is ignored. A newer trusted acknowledgement supersedes an older one even when the newer SHA lacks ancestry evidence. Non-owner, non-Sourcery actors (including other bots, contributors, and organization members who do not match the organization-owner segment) without an anchored SHA acknowledgement remain rejected. An ancestry match proves commit membership, not behavioral correctness. These rules apply only to Sourcery; other reviewers retain their own normalizer contracts.
6. **Semantic Staleness on Unchanged Commits**: A passing check and an approved review can both become semantically stale without any new commit being pushed. For example:
   - Merge Verdict evaluates commit `abc123f` and publishes success.
   - An automated reviewer (such as CodeRabbit or Sourcery) subsequently posts a critical blocking finding against `abc123f`.
   - The commit SHA has not changed.
   - GitHub has no native reason to invalidate the existing successful status check.
   - Merge Verdict must actively handle this by executing immediate invalidation whenever new review events arrive.

Accordingly, Merge Verdict documentation, commit messages, and status outputs must use precise terminology such as **review reconciliation**, **policy compliance**, and **satisfaction of required criteria**, avoiding unfounded claims of code correctness.

## 3. Required Verification Conditions

A pull request is eligible for a passing verdict (`PASS`) and a successful `merge-verdict` check run if and only if all eight of the following conditions are simultaneously met:

### Condition 1: Required CI Checks Succeeded

Every status check, workflow run, and check run configured in the policy's required checks list (e.g. `ci / test`, `runner / actionlint`, `runner / biome`, `CodeQL`) must report a status of `completed` and a conclusion of `success` (or an explicitly permitted conclusion such as `neutral` or `skipped` when configured in repository policy).

- `failure`, `timed_out`, `action_required`: Immediate policy failure (`FAIL`).
- `queued`, `in_progress`: Immediate pending status (`PENDING`).
- `neutral`, `skipped`, `cancelled`: Treated as `FAIL` unless explicitly permitted in repository configuration.

> [!IMPORTANT]
> **Critical GitHub Platform Behavior Regarding `neutral` and `skipped` Conclusions:**
> GitHub branch protection considers `neutral` and `skipped` conclusions acceptable for required checks. Therefore, Merge Verdict must publish conclusion `success` only for an actual policy pass, and must use an explicit blocking conclusion (`failure` or `action_required`) for every other terminal outcome (`FAIL`, `STALE`, `ERROR`, or unfulfilled checks). Publishing `neutral` or `skipped` would allow GitHub branch protection to permit merging without verification.

### Condition 2: Required Reviewers Completed

Every reviewer configured as mandatory (e.g. `coderabbitai`, `sourcery-ai`, `chatgpt-codex-connector`, `deepseek-review`) must have submitted a completed review evaluation for the current PR snapshot.

- A missing reviewer run is treated as `PENDING`, not `PASS`. The system never assumes that the absence of comments indicates approval.
- Rate-limited runs (such as CodeRabbit returning a neutral check with a rate-limit notice) are treated as incomplete/unfulfilled unless an explicit fallback exemption is configured.

### Condition 3: No Unresolved Blocking Review Threads

Every review comment thread must be in state `isResolved: true`.

- If any thread remains unresolved (`isResolved: false`), the policy evaluates the findings within that thread.
- If the thread contains an actionable blocking finding, verification resolves to `FAIL`.
- If the thread is classified as purely advisory or informational under policy, it may be exempted if advisory exemption is explicitly enabled in `.github/merge-verdict.yml`.

### Condition 4: No Outstanding Blocking Review Decisions

No required reviewer may have an active review submission with state `CHANGES_REQUESTED`.

- If a reviewer previously submitted `CHANGES_REQUESTED`, that review must be explicitly superseded by a subsequent `APPROVED` or `COMMENTED` review from that reviewer, or dismissed by an authorized repository administrator.

### Condition 5: Reviewer Freshness (No Stale Evidence)

Every required reviewer result must evaluate the current PR head commit SHA.

- If a reviewer posted a review or summary matching commit `SHA-A`, and a subsequent commit `SHA-B` was pushed, that reviewer's state is considered stale.
- Stale reviewer evaluations must not be used to satisfy reviewer completion requirements.

### Condition 6: Unchanged PR and Review Snapshot

The PR snapshot must remain strictly identical between the beginning of evaluation and the final publication of results.

- If the PR head SHA changes or new comments arrive during evaluation, the evaluation is declared `STALE` and aborted without publishing a passing verdict.

### Condition 7: Error-Free Execution

The verification engine itself must have completed all API queries, normalization routines, and policy checks without unhandled exceptions or network timeouts. Any execution anomaly forces an outcome of `ERROR`.

### Condition 8: Repository-Specific Policy Constraints

Any custom repository rules configured in `.github/merge-verdict.yml` (such as minimum test coverage thresholds, required ticket references, or mandatory human review tags) must be satisfied.

## 4. Required Status Check vs. Formal PR Approval

### 4.1. Reliability Comparison

| Dimension                               | Required Check (Checks API)                                      | Formal PR Review Approval                         |
| :-------------------------------------- | :--------------------------------------------------------------- | :------------------------------------------------ |
| Enforcing automated criteria            | Explicit success/failure result enforced by branch protection    | Only if qualifying human/bot reviews are required |
| Evidence and auditability               | Structured report, annotations, commit-pinned links              | Plain review body text                            |
| Human accountability                    | Automated system verification record                             | Reviewer identity endorsing changes               |
| Handling later code changes             | Automatically invalidates (prior SHA checks do not satisfy head) | Depends on "Dismiss stale approvals" setting      |
| Handling new comments on unchanged code | Requires explicit invalidation                                   | Requires explicit dismissal                       |
| Independence from AI decisions          | Deterministic gate remains authoritative                         | Can be conflated with LLM approval                |

### 4.2. What the Required Check Records

Merge Verdict uses the GitHub Checks API (`POST /repos/{owner}/{repo}/check-runs`) using authorized workflow credentials or a dedicated GitHub App installation token, rather than simple commit statuses. Both require effective `checks: write` permission and verification of the intended source App. Check runs provide rich Markdown summaries, detailed finding sections, metrics, and file-level annotations directly within the GitHub PR Checks tab.

An illustrative check report rendered in the PR Checks tab:

```markdown
### merge-verdict / review-reconciliation

**Verdict:** Failure

- Unresolved threads: 2
- Resolved threads: 8
- Required CI: 4/4
- Verified PR head: `abc123f498c181b234567890abcdef1234567890`

#### Outstanding Concerns

- **Thread #1 - Possible race condition**
  `src/sync/queue.ts:84`
  The new code does not establish that concurrent retries are serialized.
- **Thread #2 - Missing regression test**
  `tests/sync.test.ts:121`
  No test demonstrates recovery after an interrupted retry.

#### Verified CI Evidence

- Unit tests: passed (48 tests)
- Typecheck: passed
- Biome linter: passed
- CodeQL: passed
```

### 4.3. Persisted Machine-Readable Verification Evidence Schema

In addition to human-readable Markdown output, every check run persists a structured machine-readable JSON payload in the check run `output.text` or attached artifact:

```json
{
  "repository": "gordonpn/merge-verdict",
  "prNumber": 18,
  "headSha": "fae800c4bf2c14072460e4b2a1790f29c96385a9",
  "reviewStateDigest": "9d8e7f6a5b4c3d2e1f0a...",
  "policyVersion": "abce24b54d40470d402f8052c31c5a2f0e0dc0a8",
  "capturedAt": "2026-11-02T18:00:00.000Z",
  "findings": [
    {
      "threadId": "PRRT_kwDOVb9FLs6yKYmE",
      "reviewerId": "chatgpt-codex-connector",
      "severity": "MEDIUM",
      "isResolved": true,
      "sourcePermalink": "https://github.com/gordonpn/merge-verdict/blob/fae800c4bf2c14072460e4b2a1790f29c96385a9/src/models/snapshot.ts#L77",
      "explanation": "Resolved in commit fae800c"
    }
  ],
  "checkRuns": [
    {
      "id": "124350115197",
      "name": "CodeRabbit",
      "conclusion": "neutral",
      "evaluatedSha": "fae800c4bf2c14072460e4b2a1790f29c96385a9",
      "runUrl": "https://github.com/gordonpn/merge-verdict/runs/124350115197"
    }
  ],
  "semanticVerification": {
    "invoked": false,
    "model": null,
    "durationMs": 0
  }
}
```

Permalinks must always be pinned to the verified 40-character commit SHA, never to moving branch refs.

### 4.4. Three-Stage Approval Model and Provider Abstraction

Merge Verdict strictly separates three concepts that are often conflated in automated review systems:

1. **Verification Assessment (`verdict`)**: Whether the PR snapshot satisfies all required policy conditions (`PASS`, `PENDING`, `FAIL`, `STALE`, `ERROR`).
2. **Approval Emission Eligibility**: Whether repository configuration and matched path risk tiers permit issuing or requesting an automated `APPROVE` review.
3. **Merge-Rule Recognition**: Whether GitHub branch protection recognizes that approval as satisfying a required-review threshold. Merge Verdict never reports that a posted bot approval unblocked merging unless verified against repository review state.

When verification passes (`PASS`) and the matched risk tier permits automated approval, Merge Verdict delegates review publication to a configurable approval provider:

- `github_copilot`: Requests or verifies a review from GitHub's native `copilot-pull-request-reviewer[bot]` on the current `head_sha` (which can count toward required review counts when repository settings enable Copilot approvals) and confirms whether its `APPROVE` review is active.
- `github_app`: Submits a compact `APPROVE` review via the Merge Verdict GitHub App identity (`merge-verdict[bot]`) referring directly to the authoritative check run:
  > Merge Verdict approved commit `abc123f` after reconciling 10 review threads and verifying four required CI checks. See the linked verification report for supporting evidence.
- `none`: Publishes only the authoritative `merge-verdict` check run without emitting a formal PR approval review.

Reasons formal PR approval remains secondary to the `merge-verdict` check run across all providers:

- GitHub prevents PR authors from approving their own pull requests (API returns HTTP 422).
- GitHub Copilot's merge-approval privilege does not generalize to arbitrary third-party GitHub Apps under human or Code Owner review rules.
- Approval invalidation upon new commits depends on repository settings ("Dismiss stale approvals").
- New review comments on unchanged commits do not natively dismiss existing approvals (including native Copilot approvals).

## 5. Fast Invalidation Path and Lifecycle Management

To close the race window where a previously passing check run could be used to merge code after new review comments arrive:

1. **Fast Invalidation Path**:
   Upon receiving any PR update, comment, or review event, the trigger layer immediately updates the `merge-verdict` check run status to `in_progress` or non-passing before launching the full evaluation engine or optional semantic models.
2. **Deterministic Evaluation**:
   The engine collects snapshot data, computes the state fingerprint, normalizes findings, and evaluates policy conditions.
3. **Pre-Publication Revalidation**:
   The engine re-verifies that the head SHA and review state fingerprint match the initial snapshot.
4. **Final Publication**:
   - If verdict is `PASS`: update check run status to `completed` with conclusion `success`, and execute the configured approval provider (`github_copilot`, `github_app`, or `none`) if the matched path risk tier permits automated approval.
   - If verdict is `PENDING`: update or maintain check run status as `in_progress` with conclusion `null`, withholding approvals while awaiting in-flight CI runs or reviewer evaluations.
   - If verdict is `FAIL` or `ERROR`: update check run status to `completed` with conclusion `failure` or `action_required`, and dismiss any prior approval review.
   - If verdict is `STALE`: re-read the current `merge-verdict` check ownership. Do not publish only when a newer evaluation already owns the check with status `in_progress` or a blocking conclusion. Otherwise, publish a blocking conclusion to prevent a prior success from remaining mergeable.
5. **Defense in Depth**:
   Repositories should enable GitHub's native "Require conversation resolution before merging" branch protection setting as an independent safeguard against race conditions.

## 6. Synthetic Merge Commits and Merge Queue Integration

When repositories use GitHub Merge Queues:

- GitHub creates a synthetic test-merge commit (`refs/pull/123/merge` or temporary merge queue ref) combining the PR branch with target `main`.
- Workflows triggered by `merge_group` evaluate this synthetic merge commit SHA rather than the PR branch head SHA.
- Merge Verdict detects whether the triggering event is a standard pull request or a `merge_group` event, binding its snapshot verification and status check to the corresponding target SHA.

## 7. Version-Controlled Policy Authority, Path Risk Tiers, and Effort Levels

### 7.1. Base-Branch Policy Authority and Memory Separation

All verification policies, required checks, mandatory reviewers, path risk tiers, and severity exemptions must reside in version control (specifically `.github/merge-verdict.yml`).

- **Base-Branch Trust Boundary**: Unlike tools (such as GitHub Copilot) that read custom instructions and skills from the pull request's head branch, Merge Verdict always loads `.github/merge-verdict.yml` from the **protected base branch revision** (`pull_request.base.sha` for pull requests, or `merge_group.base_sha` / `merge_group.base_ref` for merge queues). An unmerged pull request cannot modify the verification rules or risk tiers that govern its own evaluation.
- **Version Control Over Persistent Memory**: Persistent agent memory may store personal developer habits or lightweight session context, but version-controlled repository policy always takes precedence. Inferred developer preferences or repeated observations (for example, noticing that low-priority findings were previously ignored or that threads are usually resolved after a commit) must never silently weaken verification gates; any policy change must follow: observed behavior -> proposed convention with evidence and trade-offs -> explicit, reviewed commit merged into the base branch.
- The policy evaluator records the `policyVersion` commit SHA in every check report for full traceability.

### 7.2. Path-Based Risk Tiers and Strictest-Tier-Wins Rule

Repositories can define path-scoped risk tiers in `.github/merge-verdict.yml` to tailor automated approval eligibility, human review requirements, and verification effort to the sensitivity of modified files:

- **Low-Risk Paths** (for example `docs/**`, `**/*.md`): Eligible for automated approval (`automated_approval: allowed`) and deterministic or `lite` review effort.
- **High-Risk Paths** (for example `.github/workflows/**`, `src/auth/**`, `src/security/**`): Can require additional review evidence (`automated_approval: additional_review`), elevated review effort (`balanced` or `max`), or mandatory human endorsement (`require_human_review: true`).
- **Strictest-Tier-Wins Rule**: For a pull request modifying files across multiple tiers, the strictest matching risk tier governs the entire pull request. Files that do not match an explicit low-risk pattern default to the repository's strictest baseline tier (fail-closed).

### 7.3. Configurable Verification and Review Effort

Rather than unconditionally invoking the most expensive model or multi-agent review mode on every commit push, Merge Verdict supports tiered effort control (`lite`, `balanced`, `max`):

- `lite`: Purely deterministic metadata and check-run reconciliation (zero inference cost), or lightweight reviewer effort on low-risk documentation changes.
- `balanced`: Standard multi-reviewer reconciliation with targeted single-pass semantic escalation only when an unresolved thread has a concrete diff modification on the reported lines.
- `max`: Reserved for high-risk path tiers or contested security-sensitive findings where deep semantic diff verification or `Max`-effort Copilot re-review is warranted.

### 7.4. Illustrative Policy Configuration (`.github/merge-verdict.yml`)

```yaml
verification:
  require_current_head_sha: true
  require_resolved_threads: true
  require_successful_ci: true
  require_code_evidence: true

approval:
  required_check: merge-verdict
  providers:
    - github_copilot
    - github_app
  require_verified_commit: true

  risk:
    low:
      paths:
        - "docs/**"
        - "**/*.md"
      automated_approval: allowed
      effort: lite

    high:
      paths:
        - ".github/workflows/**"
        - "src/auth/**"
        - "src/security/**"
      automated_approval: additional_review
      require_human_review: true
      effort: max
```

## 8. Finding Severity Classification and Handling

Findings extracted from reviewer comments and check runs are classified into four severity tiers:

| Severity Tier             | Definition and Examples                                                                          | Thread Resolution Required | Blocks PR Approval?                   |
| :------------------------ | :----------------------------------------------------------------------------------------------- | :------------------------- | :------------------------------------ |
| `BLOCKER` / `P0`          | Security vulnerabilities, data corruption, crashes, authentication bypasses, broken contracts.   | Yes                        | Yes (Always blocks)                   |
| `HIGH` / `P1`             | Functional bugs, logic inversions, broken state machines, transaction/sign invariant violations. | Yes                        | Yes (Always blocks)                   |
| `MEDIUM` / `P2`           | Boundary condition edge cases, missing defensive checks, dead branches, minor performance risks. | Yes                        | Yes (Blocks by default, configurable) |
| `LOW` / `P3` / `ADVISORY` | Style observations, documentation typos, speculative suggestions, walkthrough guides, bot tips.  | No                         | No (Informational only)               |

## 9. Stale Review Evaluation Rules

Pull requests frequently evolve through multiple commits. Merge Verdict enforces strict commit-freshness rules:

1. **Commit Invalidation**: Any commit push (`synchronize` event) immediately invalidates previous reviewer approvals and passes.
2. **Reviewer SHA Tracking**: Reviewers that emit commit metadata (such as Codex summary JSON `<!-- codex-review-state:v1 {"commit_sha":"..."} -->`, Sourcery commit hashes, or DeepSeek commit IDs) are checked directly against `pull_request.head.sha`.
3. **Check Run SHA Association**: Check runs published via the GitHub Checks API are tied to specific commit SHAs. A passing check run on an older commit does not satisfy a check requirement on the current head commit.
4. **Outdated Threads**: If a review thread was created on an older commit and GitHub marks it `isOutdated: true`, it is still considered unresolved unless explicitly marked `isResolved: true` or evaluated by semantic verification.

## 10. Optional Semantic Verification Escalation

Deterministic rules handle the vast majority of verification cases. However, edge cases arise where a developer pushes a code commit that modifies the reported code line, but the automated reviewer does not automatically resolve the thread.

When `semantic_verification.enabled: true` is configured:

1. **Escalation Boundary**: Only unresolved threads with actionable findings on modified files are eligible for semantic escalation.
2. **Payload Containment**: The LLM is provided only:
   - The original finding title and description.
   - The file path and line numbers.
   - The Git diff hunk for that file between the finding commit and the current head commit.
   - The developer's resolution comment.
3. **Allowed Verdicts**:
   - `RESOLVED`: Concrete evidence in the diff proves the specific concern described in the finding was addressed.
   - `UNRESOLVED`: The diff does not address the concern, introduces a partial fix, or the issue persists.
   - `NOT_APPLICABLE`: The relevant code was deleted or fundamentally refactored, rendering the original finding obsolete.
   - `UNCERTAIN`: Evidence is ambiguous or insufficient to determine resolution.
4. **Fail-Closed Rule**: Both `UNRESOLVED` and `UNCERTAIN` result in the thread remaining unresolved, blocking PR approval.

### 10.1. Head-SHA-Pinned Maintainer Waivers

When an automated reviewer hits a rate limit or emits a persistent false positive in sticky summary state, a human repository maintainer can waive the blocker for a single commit via PR conversation comment (and re-run evaluation via workflow trigger or `workflow_dispatch`). `OWNER`, `MEMBER`, or `COLLABORATOR` affiliation with `authorType == "User"` is not sufficient. The actor's effective repository permission must be `write`, `maintain`, or `admin`:

```text
/merge-verdict waive reviewer <reviewer-id> sha <40-hex-head-sha> --reason <rationale>
/merge-verdict waive finding <finding-id> sha <40-hex-head-sha> --reason <rationale>
/merge-verdict waive finding <reviewer-id>/<finding-id> sha <40-hex-head-sha> --reason <rationale>
```

- **Authorization & Anti-Spoofing**: Bot accounts (`[bot]` or `authorType != "User"`), non-collaborator associations (`CONTRIBUTOR`, `NONE`, missing), effective permissions other than `write`, `maintain`, or `admin` (`read`, `triage`, `none`, empty, unknown, or a missing permission lookup), and commands inside Markdown code fences, indented code blocks, or blockquotes (including lazy continuations until a blank line) are ignored fail-closed. An HTML comment opened on a blockquote line still hides later commands until its closer, including after the blank line that ends the quote. Fence-like lines inside an open HTML comment do not start a fence, so the comment closer still ends the comment. A `<!--` inside a single-line backtick span does not open a comment. Backslash-escaped opening backticks are literal; backslashes inside a code span are literal too. Inside a real HTML comment, the first `-->` closes it even when surrounded by backticks, because HTML comment contents are raw. LF, CRLF, and CR separate lines. These rules follow [CommonMark's backslash escapes, code spans, and raw HTML](https://spec.commonmark.org/0.31.2/). A fence that opens after a list marker, including a nested marker or a later line of that item, is still a fence. A later line counts when its leading spaces or tab stops reach the item content column and stay fewer than four columns past it. Those lines stay inside until the matching closer. Duplicate waivers for the same target resolve by latest comment timestamp, then comment ID, then line order.
- **Bounded permission lookups**: The collector calls the collaborator permission endpoint, which GitHub authorizes with repository Metadata read, for at most 20 distinct eligible humans. A comment spends that budget only when the policy parser accepts a waiver command in it, including case variants and commands with HTML comments removed. Fenced, quoted, and indented examples do not spend the budget. The first 20 distinct authors in collected comment order are looked up. Authors past the cap, and authors whose lookup fails with anything other than HTTP 404, stay unknown and cannot waive. A 404 is permission `none`. Neither case fails the rest of the snapshot or turns the evaluation into `ERROR`.
- **Strict Head-SHA Pinning**: A waiver applies only when its 40-character SHA matches `pull_request.head.sha`. Any new commit automatically invalidates prior waivers.
- **Scoped Override & Audit Trail**: `waive reviewer` applies to non-`FAILED` reviewer completion/freshness (Conditions 2 and 5), normalized `CHANGES_REQUESTED` verdicts from that reviewer (Condition 4), and non-thread findings from that reviewer (Condition 3). `waive finding` waives only the named non-thread finding ID, requiring `<reviewer-id>/<finding-id>` whenever multiple unresolved findings share the same finding ID. A target that contains `/` is only that qualified form: it does not also match a different reviewer's finding whose entire ID is the same string. Waivers never bypass required CI checks (Condition 1), native blocking review counts, open GitHub review threads, snapshot drift (`STALE`), execution errors (`ERROR` including `FAILED` reviewers), or custom repository rules (Condition 8). Waived non-thread findings are omitted from the `## Unresolved findings` table and recorded in the `## Applied waivers` audit table and summary of the `merge-verdict` check run.

### 10.2. Long-Window Rate Limits

Repositories encountering multi-hour or multi-day external reviewer quota lockouts can configure shorter exemptions for long-window rate limits:

```yaml
allow_advisory_exemptions: true
rate_limit_timeout_minutes: 30
long_window_rate_limit_timeout_minutes: 0
```

- **Rate-Limit Windows (`burst` vs `long_window`)**: Reviewer normalizers tag head-matched rate-limit evidence with `rateLimitWindow`: short cooldowns use `"burst"` (governed by `rate_limit_timeout_minutes`), while multi-hour, daily/weekly budget, or insufficient-quota notices use `"long_window"`. When `allow_advisory_exemptions: true` and `long_window_rate_limit_timeout_minutes` (`0 <= long_window_rate_limit_timeout_minutes <= rate_limit_timeout_minutes`) is set, `"long_window"` reviewers use the shorter timeout (or `0` for immediate exemption on current head evidence without unresolved blocking findings or `CHANGES_REQUESTED`).
- **Diagnostic Provenance**: Classification is a heuristic over trusted reviewer diagnostics. Generic usage-limit or review-budget wording alone defaults to `burst`; an explicit retry under two hours takes precedence over quota wording. CodeRabbit and Sourcery prefer eligible comments at or after the check completion and pair their text with their own update/creation timestamp. A valid current-head rate-limit check is still required before such a comment can start an exemption timer. Codex persistent state comments use their update timestamp, falling back to creation only when no update exists. Invalid or unbound timestamps never start an exemption timer.

### 10.3. Fallback Reviewer Groups

Repositories with multiple automated reviewers can configure pooled quorum requirements:

```yaml
required_reviewer_groups:
  - name: ai-review-quorum
    min_completed: 1
    reviewers:
      - coderabbitai
      - deepseek-review
      - pr-agent
```

- **Quorum Semantics (`required_reviewer_groups`)**: Each group requires at least `min_completed` (default `1`) distinct reviewers from `reviewers` to have a completed, fresh review on `head_sha` (or an eligible rate-limit exemption or `waive reviewer` override). When satisfied, the group passes Condition 2 (`REVIEWER_GROUP_INCOMPLETE`) and Condition 5 (`REVIEWER_GROUP_STALE`). If fewer than `min_completed` non-`FAILED` members remain in the group, `FAILED` members fail Condition 2 with `ERROR` (`REVIEWER_EXECUTION_FAILED`). Strict `required_reviewers` continues to require every listed reviewer when configured.
- **Distinct Reason Subjects**: Explicit group names must be unique case-insensitively. Parsing also rejects a name that equals another group's joined members. Joined members are that group's reviewers after exact deduplication, default sort, and comma join, which is the reason subject used when a group has no name. A name may equal its own group's joined members. Quorum, waiver, and Condition 5 behavior are unchanged.
- **Finding & Verdict Isolation**: Even when a fallback reviewer satisfies a group's completion quorum, every member of every configured group remains subject to Condition 3 (unresolved blocking findings) and Condition 4 (`CHANGES_REQUESTED` decisions).
- **Distinctness and Waiting**: A member covered by a waiver counts once within its group, including when its completed evidence is stale. Pools are independent: a fresh reviewer may satisfy multiple pools containing that reviewer. An unmet pool with enough unconsumed stale completions waits on Condition 5; a remaining completion deficit also emits Condition 2. Unrecoverable execution failures retain `ERROR` precedence.

## 11. Policy Truth Table / Decision Matrix

The following decision matrix defines the final verdict based on system inputs. A reviewer record with status `STALE` because it targets an older SHA yields overall `PENDING` while fresh review is required (case 7). Overall `STALE` instead identifies an evaluation whose snapshot changed during execution (case 8). These states must have separate tests.

All publication columns describe Checks API check runs. No legacy commit-status publishing fallback is supported. For case 8, no write is allowed only when a newer evaluation already owns an in-progress or blocking check; otherwise publish a blocking conclusion.

| Case | Required CI Checks  | Required Reviewers Completed  | Unresolved Blocking Threads | Active CHANGES_REQUESTED | Reviewer Results Fresh? | Snapshot Unchanged? | Verdict   | Check Run Status        | Check Run Conclusion          | PR Approval Review                        |
| :--- | :------------------ | :---------------------------- | :-------------------------- | :----------------------- | :---------------------- | :------------------ | :-------- | :---------------------- | :---------------------------- | :---------------------------------------- |
| 1    | All Success         | All Complete                  | None (All Resolved)         | None                     | Yes                     | Yes                 | `PASS`    | `completed`             | `success`                     | Submit `APPROVE` if eligible; or withhold |
| 2    | Queued / Running    | Any Incomplete                | None                        | None                     | Yes                     | Yes                 | `PENDING` | `in_progress`           | `null`                        | Withhold                                  |
| 3    | Any Failed          | All Complete                  | None                        | None                     | Yes                     | Yes                 | `FAIL`    | `completed`             | `failure`                     | Withhold / Dismiss                        |
| 4    | All Success         | Any Incomplete / Rate-Limited | None                        | None                     | Yes                     | Yes                 | `PENDING` | `in_progress`           | `null`                        | Withhold                                  |
| 5    | All Success         | All Complete                  | >= 1 Unresolved             | None                     | Yes                     | Yes                 | `FAIL`    | `completed`             | `failure`                     | Withhold / Dismiss                        |
| 6    | All Success         | All Complete                  | None                        | >= 1 Active              | Yes                     | Yes                 | `FAIL`    | `completed`             | `failure`                     | Withhold / Dismiss                        |
| 7    | All Success         | All Complete                  | None                        | None                     | No (Stale SHA)          | Yes                 | `PENDING` | `in_progress`           | `null`                        | Withhold                                  |
| 8    | All Success         | All Complete                  | None                        | None                     | Yes                     | No (Race)           | `STALE`   | `completed` or no write | `action_required` or no write | Withhold / Abort                          |
| 9    | API Error / Timeout | N/A                           | N/A                         | N/A                      | N/A                     | N/A                 | `ERROR`   | `completed`             | `failure`                     | Withhold / Dismiss                        |
