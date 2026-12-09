# Merge Verdict Architecture

## 1. System Overview

Merge Verdict is an automated pull request verification and approval system. It operates as an Actions-first engine that queries GitHub APIs to assess review completion, thread resolution, check runs, and reviewer freshness, then publishes a required status check and an official pull request approval review.

The architecture emphasizes:

- **Zero operational overhead**: Runs directly inside GitHub Actions without requiring an external database or persistent compute.
- **Strict decoupling**: Core verification logic is isolated in an engine library independent of the GitHub Actions runner wrapper.
- **Fail-closed deterministic execution**: Verification verdicts are computed deterministically from authoritative GitHub snapshots before any optional AI inference is consulted.

## 2. High-Level Component Architecture

The diagram below illustrates the major system components and data boundaries.

```mermaid
flowchart TD
    subgraph GitHubPlatform["GitHub Platform"]
        PREvents["PR Events\n(commits, comments, reviews)"]
        GHAPIs["GitHub APIs\n(GraphQL & REST)"]
        CheckStatus["Status Check & Review\n(merge-verdict, APPROVE)"]
    end

    subgraph TriggerLayer["Trigger & Ingestion Layer"]
        ActionWorkflow["GitHub Actions Workflow\n(.github/workflows/merge-verdict.yml)"]
        CFBridge["Optional Webhook Bridge\n(Cloudflare Worker)"]
    end

    subgraph CoreEngine["Merge Verdict Engine (TypeScript)"]
        Collector["GitHub Data Collector\n(Octokit REST & GraphQL)"]
        Normalizer["Reviewer Normalization Layer\n(Adapters for CodeRabbit, Sourcery, Codex, etc.)"]
        PolicyEngine["Deterministic Policy Engine\n(Rules, freshness, thread verification)"]
        SemanticEngine["Optional Semantic Engine\n(OpenAI-compatible SDK / DeepSeek)"]
        Publisher["Verdict & Approval Publisher\n(Checks API & Review API)"]
    end

    PREvents --> ActionWorkflow
    PREvents -.->|pull_request_review_thread| CFBridge
    CFBridge -.->|workflow_dispatch| ActionWorkflow

    ActionWorkflow --> Collector
    Collector --> GHAPIs
    GHAPIs --> Collector

    Collector --> Normalizer
    Normalizer --> PolicyEngine

    PolicyEngine -->|Ambiguous findings (optional)| SemanticEngine
    SemanticEngine -->|Semantic verdict| PolicyEngine

    PolicyEngine --> Publisher
    Publisher --> CheckStatus
```

## 3. Subsystem Breakdown and Responsibilities

### 3.1. Ingestion and Trigger Subsystem

The trigger subsystem is responsible for invoking the verification engine whenever a relevant change occurs on a pull request.

- **Primary Execution Engine**: GitHub Actions workflows running Node.js 24+.
- **Workflow Triggers** (`.github/workflows/merge-verdict.yml`):
  - `pull_request_review`: `submitted`, `edited`, `dismissed`
  - `issue_comment`: `created`, `edited`, `deleted`
  - `check_run`: `completed` (external third-party GitHub App checks)
  - `workflow_run`: `completed` (authoritative trigger on CI pipeline and Actions reviewer finish)
  - `workflow_dispatch`: Manual invocation or programmatic trigger from external bridge
- **Omitted triggers**: `pull_request_target` is excluded from this repository's workflow triggers because GitHub's default public-repository execution policy blocks it at startup (`startup_failure`); pushes refresh automatically upon eligible same-repository `workflow_run` and `check_run` completions, while fork PRs, draft PRs, path-filtered or skipped CI, and `ready_for_review` or `reopened` transitions without new completions rely on collaborator `issue_comment` or `workflow_dispatch` (the optional webhook relay dispatches only for `pull_request_review_thread` resolved or unresolved events). `pull_request_review_comment` is also omitted from this repository's workflow to prevent rapid review-thread reply bursts from overflowing the 1-active plus 1-pending concurrency group and leaving cancelled `runner / merge-verdict` runs (`UNSTABLE`) on PR commits (while remaining supported in the action runtime for custom workflows).
- **Not wired**: `merge_group` / `checks_requested`. The activated workflow does not evaluate a merge queue. That integration is tracked in #170.
- **Optional Webhook Bridge**: A serverless edge function (such as Cloudflare Worker) that listens for `pull_request_review_thread` events (`resolved`, `unresolved`), which GitHub Actions cannot trigger on natively. The bridge dispatches a `workflow_dispatch` run to the target repository.

### 3.2. GitHub Data Collector

The data collector queries the GitHub REST and GraphQL APIs to assemble a coherent point-in-time snapshot of the PR.

Responsibilities:

- Fetch PR metadata: base branch, head branch, head SHA, mergeable status, draft state, author identity, and changed file paths.
- Query review threads via GraphQL: thread ID, resolution status (`isResolved`), resolved by user, outdated status (`isOutdated`), and thread comment history.
- Query top-level PR conversation comments: comment ID, author, body, update timestamp, and body digest for reviewer summaries and commands.
- Query pull request reviews: reviewer identity, state (`APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`), submission timestamp, commit SHA associated with the review.
- Query check runs and commit statuses: check names, status (`queued`, `in_progress`, `completed`), conclusion (`success`, `failure`, `neutral`, `cancelled`, `timed_out`, `skipped`), and started/completed timestamps.
- Read repository configuration file (`.github/merge-verdict.yml`) exclusively from the protected base branch revision (`pull_request.base.sha`) and record that exact commit SHA as `policyVersion`, preventing an unmerged pull request from tampering with its own verification rules or risk tiers. The current collector does not read a merge-queue base ref.

### 3.3. Reviewer Normalization Layer

External review tools present findings in radically different formats. The normalization layer converts these heterogeneous outputs into strongly typed `NormalizedFinding` and `ReviewerExecutionRecord` objects.

Standardized adapter responsibilities:

- **CodeRabbit Adapter**: Parses summary comments, identifies free-tier rate limit warnings (which produce neutral check runs without actual review), extracts inline actionable findings, and filters out high-level change summaries and promotional links.
- **Sourcery Adapter**: Extracts inline review comments, maps severity badges (High, Medium, Low) to normalized severities, tracks explicit author acknowledgements (such as `Addressed in [commit]`), and recognizes bot thread resolutions.
- **Codex Adapter**: Detects machine-readable review state markers (such as `<!-- codex-review-state:v1 ... -->`), extracts target commit SHA, verification status, and unresolved finding counters.
- **GitHub Copilot Adapter**: Normalizes reviews from `copilot-pull-request-reviewer[bot]`, extracts approval readiness assessments and inline review threads, and verifies reviewer freshness by comparing `review.commit_id` against the current PR `head_sha`. Publication uses that same pull request head SHA. A synthetic merge-queue SHA is not a current publication target.
- **DeepSeek Review Adapter**: Parses textual verdicts from workflow outputs or PR comments (e.g. `APPROVE`, `APPROVE WITH MINOR FINDINGS`, `REQUEST CHANGES`, `BLOCK`), extracts material findings and failure scenarios.
- **PR-Agent Adapter**: Parses ticket compliance analysis and review guide comments.
- **Generic Linter / Status Adapter**: Normalizes GitHub check runs (Biome, Actionlint, CodeQL, CI test suites) into uniform check assertions.

### 3.4. Deterministic Policy Engine

The core policy engine evaluates the normalized snapshot against configured rules without calling external AI models.

Responsibilities:

- **Required Check Rule**: Asserts that every configured CI check has completed with conclusion `success`, or with `neutral` or `skipped` when explicitly permitted by repository configuration.
- **Reviewer Completion Rule**: Asserts that all mandatory reviewers have posted completed reviews for the current PR snapshot.
- **Thread Resolution Rule**: Asserts that no review threads remain unresolved, or that all unresolved threads are non-blocking advisory notes according to policy.
- **Blocking Decision Rule**: Asserts that no active `CHANGES_REQUESTED` review decisions remain.
- **Freshness Rule**: Asserts that all reviewer findings and review states evaluate the current PR head SHA.
- **Path Risk-Tier Rule**: Evaluates modified file paths against repository-defined risk tiers (`low`, `high`) using the strictest-matching-tier-wins rule to determine automated approval eligibility, mandatory human review requirements, and verification effort level (`lite`, `balanced`, `max`).
- **Atomic Pre-Flight Guard**: Computes a state fingerprint of the PR snapshot (including `head_sha`, thread states, review submissions, and mutable thread or top-level comment identifiers, update timestamps, and body digests) and re-verifies that the fingerprint has not mutated before proceeding to publication.

### 3.5. Optional Semantic Verification Engine

When deterministic rules encounter ambiguous findings (for example, a thread left unresolved where the developer pushed a commit claiming a fix, but the reviewer has not acknowledged it), the policy engine can escalate the specific finding to the semantic engine.

Characteristics:

- Communicates with any OpenAI-compatible API endpoint (such as DeepSeek).
- Conditioned on configured effort tiers (`lite`, `balanced`, `max`) so expensive semantic inference is invoked only for unresolved ambiguity or high-risk file paths.
- Receives only the isolated finding, the specific code diff hunk, and developer comments.
- Uses structured JSON outputs with strict Zod validation.
- Operates under strict token and budget limits.
- Fails closed: if the LLM output is ambiguous, malformed, or uncertain, the finding remains unresolved.

### 3.6. Verdict and Approval Publisher

The publisher translates the engine verdict into official GitHub artifacts while separating the verification assessment, approval emission eligibility, and branch-protection recognition:

- **Status Check (Authoritative Gate)**:
  - The publisher calls the Checks API (`POST /repos/{owner}/{repo}/check-runs`) targeting the pull request head SHA (`pull_request.head.sha`). Merge-queue publication on `merge_group.head_sha` is not implemented. Both supported credential models use this API.
  - `PASS` completes the check with `success`; `PENDING` keeps it `in_progress` with conclusion `null`; terminal `FAIL`, `STALE`, and `ERROR` use a blocking `failure` or `action_required` conclusion. Never emit `neutral` or `skipped` for non-passing outcomes.
  - For `STALE`, skip writing only if a newer evaluation already owns an in-progress or blocking check. Otherwise publish a blocking result so an earlier success cannot remain mergeable.
  - As established in [ADR 0002](adr/0002-authoritative-status-check-vs-pr-approval.md), there is no supported legacy Commit Status API publishing fallback. External commit statuses remain collector inputs.
- **Configurable Approval Provider Abstraction (PR Review Endorsement)**: When verdict is `PASS` and the matched path risk tier permits automated approval, Merge Verdict submits or verifies a formal `APPROVE` review via a configurable provider (`github_copilot` or `github_app`):
  - `github_copilot`: Requests a Copilot code review on `head_sha` (with effort matched to the path risk tier) or verifies an existing active `APPROVE` review from `copilot-pull-request-reviewer[bot]`.
  - `github_app`: Submits an official review (`POST /repos/{owner}/{repo}/pulls/{number}/reviews`) with event `APPROVE` under the Merge Verdict App identity as a dedicated audit endorsement.
  - When a high-risk path tier requires human endorsement (`require_human_review: true`), automated `APPROVE` emission is withheld until human review is satisfied.
    If a previously approved PR becomes `FAIL` or `STALE`, the publisher dismisses its prior approval review or posts an invalidating status update.

### 3.7. Actions Execution Boundary and Invariants

- **Base-Branch Code Execution**: Across event-driven triggers, the workflow executes with elevated `checks: write` permissions. To preserve repository security boundaries, the workflow exclusively checks out and executes code from the protected base branch (`${{ github.event.repository.default_branch }}`), never executing untrusted code from pull request branches or external forks. Branch protection on the repository default branch is strictly required for this trust invariant to hold; without branch protection, direct pushes could modify base-branch workflow definitions. The workflow validates trusted checkout at runtime by asserting `git rev-parse HEAD` matches `origin/${{ github.event.repository.default_branch }}` via `scripts/assert-default-branch.sh` before running setup or building code. The assertion checks the origin repository and the checked-out commit. It does not query branch protection or rulesets. Before enabling automatic refresh, maintainers must protect the default branch and verify that changes to its workflows and evaluator code require review. A check inside the workflow cannot establish trust in the workflow that runs it.
- **Per-Head Publication Lock**: Manual and automatic evaluations use the same repository-scoped group for the resolved head SHA. An active publisher finishes while GitHub can replace the pending job for that SHA. Different SHAs use separate groups. The evaluator rechecks that the authenticated and collected heads match the lock before proceeding.
- **Workflow-Level Trigger Filtering**: In addition to engine-level validation, the workflow `if` gate directly filters `workflow_run` events to authoritative workflows (`ci`, `coverage`, `CodeQL`, `DeepSeek Review`, `PR-Agent`) from the base repository (`head_repository.full_name == github.repository`). GitHub registers default-setup CodeQL as `CodeQL`, but the Actions API can return a different name for an individual run. Automatic refresh from that completion event is unverified. Use manual dispatch if no evaluation starts. Completion events (`check_run` or `workflow_run`) with zero or multiple associated PRs are skipped by `jobs.resolve-head.if` before acquiring a publication lock. Operators should use `workflow_dispatch` with an explicit pull request number for ambiguous completion runs. Interactive bot filtering at the YAML boundary strictly excludes publisher self-bots (`merge-verdict[bot]`, `github-actions[bot]`, `dependabot[bot]`). Third-party GitHub App reviews (such as CodeRabbit, Copilot, or Sourcery) on same-repository PRs evaluate on `pull_request_review` through `ALLOWED_REVIEWER_BOTS`, while fork PRs restrict `pull_request_review` at the YAML gate because default fork permissions leave `GITHUB_TOKEN` read-only (`pull_request_review_comment` is omitted from `.github/workflows/merge-verdict.yml`, while remaining guarded by `isSelfTriggeredEvent` in the action runtime). Actions-based automated reviewers (such as PR-Agent or DeepSeek Review) execute under `github-actions[bot]` and evaluate upon workflow completion via `workflow_run: [completed]`; they are excluded from `ALLOWED_REVIEWER_BOTS` to prevent interactive review loops. Interactive comments on `issue_comment` (and `pull_request_review_comment` in the action runtime) admit only same-author collaborator comments (`OWNER`, `MEMBER`, or `COLLABORATOR` on `comment.author_association`), excluding bot-authored and cross-author comment actions from auto-refresh and preventing non-collaborator comments from displacing queued evaluations. For check run completions, the engine compares `github-actions` app slugs case-insensitively while the workflow gate matches the published spellings `github-actions` and `GitHub-Actions` exactly, bypassing them in favor of authoritative `workflow_run` triggers. During snapshot normalization, `runAction` excludes only owned Merge Verdict publication artifacts (`runner / merge-verdict` with `app.slug == "github-actions"`, and `merge-verdict` or `config.approval.required_check` with `app.slug` in `{"merge-verdict", "github-actions"}`) from `checkRuns` and `stateFingerprint`, preserving unattributed checks and third-party non-Actions GitHub App checks with colliding names. Repositories configuring a custom `approval.required_check` name must not reuse an unrelated GitHub Actions job name because `github-actions`-attributed check runs with that name are excluded as owned publication artifacts.

## 4. GitHub Actions vs. GitHub App Integration Models

Merge Verdict supports two credential models with the same Checks API publication contract. Effective permissions and the expected source App must be validated for the selected workflow event.

| Feature / Dimension             | Authorized Workflow Token                                  | Dedicated GitHub App Identity                            |
| :------------------------------ | :--------------------------------------------------------- | :------------------------------------------------------- |
| Infrastructure required         | None                                                       | GitHub App registration (free, self-hosted)              |
| Authentication credential       | Runner `${{ secrets.GITHUB_TOKEN }}`                       | Dynamic token via `${{ secrets.APP_PRIVATE_KEY }}`       |
| Status Check API                | GitHub Checks API (`POST /check-runs`)                     | GitHub Checks API (`POST /check-runs`)                   |
| Check annotations & markdown    | Structured Markdown check output                           | Full Markdown body, summary tables, inline annotations   |
| PR Approval Review              | Via configured provider and policy                         | Own App review, subject to GitHub review rules           |
| Repo settings requirement       | Effective `checks: write`; provider-specific review access | App installation access; provider-specific review access |
| Security boundary               | Bounded by workflow token permissions                      | Bounded by scoped GitHub App installation permissions    |
| Workflow dispatch compatibility | Explicit check run on evaluation SHA; verify source        | Explicit check run on evaluation SHA; verify source      |

### Relationship Between Actions and GitHub App

It is critical to recognize that GitHub Actions and GitHub Apps are complementary:

- GitHub Actions provides the **execution runtime** (compute, triggers, runner containers).
- A GitHub App provides the **integration identity and authorization** (distinct bot user, fine-grained Checks API access, independent approval authority).

Merge Verdict operates in GitHub Actions in both models. The dedicated App model mints a temporary installation access token from App credentials. A restricted workflow token must produce a setup/publication error and withhold approval rather than switch to commit statuses. See the permission and fork boundaries in [Security Architecture](security.md).

## 5. Data Flow and Event-to-Verdict Sequence

The sequence diagram below shows the implemented evaluation and Checks API publication flow inside `runAction`. The native path is a CI/check completion after a push or an eligible review/comment. Resolving a thread without a subsequent commit, check completion, or eligible comment does not start this workflow. That path uses the optional relay, which calls `workflow_dispatch`, or a manual `workflow_dispatch`. Pre-collection fast invalidation (marking an existing passing check run `in_progress` before querying the full PR snapshot) is a design target recorded in [Events and State Management](events-and-state.md#33-fast-invalidation-path-vs-evaluation-path) and is not emitted ahead of snapshot collection by the current workflow runner.

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer
    participant GH as GitHub Platform
    participant WF as GitHub Action Runner
    participant Core as Merge Verdict Engine
    participant LLM as Optional LLM (DeepSeek)

    Dev->>GH: Push commit or post an eligible review comment
    GH->>WF: Trigger workflow (workflow_run / check_run / review)
    WF->>WF: Resolve current head and acquire its publication lock
    WF->>Core: Invoke verification engine

    Core->>GH: Query PR metadata, reviews, threads, checks (REST & GraphQL)
    GH-->>Core: Return point-in-time PR review snapshot

    Core->>Core: Compute snapshot fingerprint
    Core->>Core: Normalize reviewer outputs (CodeRabbit, Sourcery, Codex)
    Core->>Core: Evaluate deterministic policies (CI, threads, freshness)

    alt Ambiguous Findings & LLM Enabled
        Core->>LLM: Send finding context + diff hunk (JSON schema)
        LLM-->>Core: Return structured evaluation (RESOLVED / UNRESOLVED)
    end

    Core->>GH: Pre-flight check: re-verify head SHA and fingerprint unchanged
    GH-->>Core: Snapshot confirmed current

    alt Verification Passed (Verdict = PASS)
        Core->>GH: Update check run 'merge-verdict' (SUCCESS)
        opt Automated Approval Eligible for Path Risk Tier
            Core->>GH: Submit PR Review (APPROVE)
        end
    else Verification Pending
        Core->>GH: Maintain check run 'merge-verdict' (IN_PROGRESS)
    else Verification Failed or Errored
        Core->>GH: Update check run 'merge-verdict' (FAILURE or ACTION_REQUIRED)
        opt Prior Approval Exists
            Core->>GH: Dismiss prior approval review
        end
    end
```

## 6. Architectural Alternatives Evaluated

Detailed design rationale and historical alternatives are recorded in:

- [ADR 0001: Actions-First Hybrid Architecture](adr/0001-actions-first-architecture.md)
- [ADR 0002: Authoritative Required Status Check vs. Formal PR Approval](adr/0002-authoritative-status-check-vs-pr-approval.md)

Summary of rejected approaches:

- **Standalone 24/7 Cloud Service with Database**: Rejected to avoid split-brain review state against GitHub, operational hosting costs, database migration complexity, and customer adoption friction.
- **Pure Actions Without GitHub App Support**: Rejected as the sole design because event permissions can restrict workflow tokens, approval providers need suitable identities, and thread resolution requires optional event bridging.
- **Formal PR Approval as Primary Merge Gate**: Rejected because PR authors cannot approve own PRs, human review thresholds conflict with bot approvals, and approvals do not dismiss automatically on new review comments on unchanged commits.
- **Heavy Agent Frameworks (LangChain, LangGraph, Vector DBs)**: Rejected because Merge Verdict is a deterministic policy reconciler, not a conversational agent. A lightweight OpenAI-compatible client adapter is sufficient for optional semantic evaluation.

## 7. Open Questions and Architectural Uncertainties

The following technical questions require live platform validation during early milestone implementation:

### 7.1. GitHub App and Copilot Approval Satisfaction Under Branch Protection

- **Uncertainty**: While GitHub Copilot (`copilot-pull-request-reviewer[bot]`) received native merge-approval privileges in October 2026 when enabled in repository settings, arbitrary third-party GitHub Apps (`merge-verdict[bot]`) do not automatically receive the same privilege under human or Code Owner review rules.
- **Recommended Default**: Rely on the required status check (`merge-verdict`) as the non-bypassable authoritative merge gate across all approval providers (`github_copilot`, `github_app`, `none`), separating the verification verdict from approval emission and merge-rule recognition.
- **Validation Plan**: Execute three live validation experiments on a disposable pull request:
  1. Whether native Copilot approval counts toward GitHub's configured required-review threshold.
  2. Whether the `merge-verdict` required check run independently blocks merging despite an active Copilot approval.
  3. Whether a new blocking review comment on an unchanged commit SHA invalidates Merge Verdict's prior `success` check run.

### 7.2. Zero-Comment Thread Resolution Latency

- **Uncertainty**: Because GitHub Actions does not trigger on `pull_request_review_thread`, zero-comment thread resolutions do not immediately trigger in-band workflows without the optional edge bridge. How frequently do developers resolve threads without leaving a comment or pushing a commit?
- **Recommended Default**: Start with in-band triggers in Milestone 2. Provide the Cloudflare Worker webhook relay in Milestone 4 for teams requiring instant zero-comment reaction.
- **Validation Plan**: Monitor user workflows and measure frequency of orphaned thread resolution events.

### 7.3. Handling External Reviewer Free-Tier Rate Limits

- **Uncertainty**: Tools like CodeRabbit return `conclusion: "neutral"` when repository hourly review quotas are exceeded. Should Merge Verdict treat this as `PENDING` (waiting for quota reset) or `FAIL`?
- **Recommended Default**: Treat as `PENDING` with a configurable timeout (default 30 minutes), after which it transitions to `FAIL` unless an explicit reviewer exemption is configured in `.github/merge-verdict.yml`.
- **Validation Plan**: Test with simulated rate-limited check runs in Milestone 1 and 2 fixtures.
