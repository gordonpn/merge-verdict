# Merge Verdict MVP Deployment and Dogfooding Guide

## 1. Overview and MVP Objective

The Minimum Viable Product (MVP) for Merge Verdict establishes an automated, evidence-driven GitHub Action that runs in pull request workflows, reconciles multiple automated code reviewers alongside CI check runs, and publishes an authoritative status check named `merge-verdict` to gate branch protection.

The system requires zero external databases, zero persistent background servers, and zero mandatory third-party API keys. It operates entirely within GitHub Actions using repository workflow permissions.

```
+-----------------------------------------------------------------------------------+
|                            GitHub Pull Request Event                              |
|           (pull_request, pull_request_review, pull_request_review_comment)        |
+-----------------------------------------------------------------------------------+
                                          |
                                          v
+-----------------------------------------------------------------------------------+
|                    Merge Verdict GitHub Action Runner                             |
|                                                                                   |
|  1. Collector (Octokit REST & GraphQL)                                            |
|     - Read PR metadata, reviews, threads, comments, CI checks, and statuses       |
|     - Read .github/merge-verdict.yml from protected base revision                 |
|                                                                                   |
|  2. Reviewer Normalizers                                                          |
|     - CodeRabbit: neutral checks, rate limits, inline comments                    |
|     - Sourcery: severity badges, addressed commits, thread resolutions           |
|     - Codex: summary JSON markers, evaluated commit SHA freshness                 |
|     - Copilot: reviews, verdicts, inline threads, freshness against head SHA      |
|     - Generic CI Checks: test, lint, and security scan conclusions                |
|                                                                                   |
|  3. Deterministic Policy Evaluator                                                |
|     - Evaluate 8 verification conditions                                          |
|     - Evaluate path-based risk tiers (strictest matching tier wins)               |
|     - Output structured verdict: PASS, PENDING, FAIL, STALE, or ERROR             |
|                                                                                   |
|  4. Publisher                                                                     |
|     - Publish authoritative merge-verdict check run (GitHub Checks API)           |
|     - Submit formal APPROVE review when eligible under configured provider        |
+-----------------------------------------------------------------------------------+
                                          |
                                          v
+-----------------------------------------------------------------------------------+
|               GitHub Branch Protection / Merge Queue Evaluation                   |
|                   (Required status check: merge-verdict)                          |
+-----------------------------------------------------------------------------------+
```

---

## 2. Component Readiness Matrix

| Component                           | Status   | Location                                                           | Notes                                                                                                |
| :---------------------------------- | :------- | :----------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- |
| **Tooling & Task Runner**           | Complete | `Justfile`, `package.json`                                         | Strict TypeScript, Biome linter, Vitest test suite.                                                  |
| **Domain Models**                   | Complete | `src/models/`                                                      | Schemas for findings, reviewer records, check runs, snapshots, state fingerprints.                   |
| **PR Data Collector**               | Complete | `src/collector/`                                                   | Octokit REST and GraphQL pagination, protected base policy retrieval, error classification.          |
| **Policy Configuration**            | Complete | `src/config/`, `src/models/config.ts`                              | Zod schema validating `.github/merge-verdict.yml` with strict typing and defaults.                   |
| **Reviewer Normalizers**            | Complete | `src/normalizers/`                                                 | Adapters for CodeRabbit, Sourcery, Codex, Copilot, and generic CI checks.                            |
| **Policy Evaluator & Risk Tiers**   | Complete | `src/policy/`                                                      | 8-condition decision engine and path risk-tier resolver.                                             |
| **Checks Report Formatter**         | Complete | `src/publisher/checks-formatter.ts`                                | Pure Markdown report builder and verdict-to-Checks-API conclusion mapper.                            |
| **Approval Provider Strategies**    | Complete | `src/publisher/approval-provider.ts`                               | Pluggable approval strategies (`github_copilot`, `github_app`, `none`).                              |
| **Standalone Bundler**              | Complete | `tsup.config.ts`, `scripts/`                                       | Standalone bundler (`tsup`) and GraphQL inlining generating `dist/index.js`.                         |
| **Checks API Publisher**            | Complete | `src/publisher/checks-api.ts`                                      | GitHub Checks API check-run publisher, stale invalidation, and owner precedence.                     |
| **Action Entry Point**              | Complete | `src/action/`, `action.yml`                                        | GitHub Action runtime orchestrator wiring collector, normalizers, evaluator, and publisher.          |
| **Dogfood Workflow & Policy**       | Complete | `.github/workflows/merge-verdict.yml`, `.github/merge-verdict.yml` | Active repository verification workflow with serialized `resolve-head` and `evaluate` jobs.          |
| **Maintainer Waivers**              | Complete | `src/policy/waivers.ts`                                            | Head-SHA-pinned `/merge-verdict waive` parser excluding code fences, quotes, and HTML comments.      |
| **Standalone Bundle (`action.js`)** | Complete | `tsup.config.ts`, `scripts/check-build.mjs`                        | Builds self-contained `dist/index.js` and `dist/action.js` bundles tested via `pnpm run test:build`. |

---

## 3. Four Steps to the Production MVP

Four focused implementation steps complete the functional loop from code ingestion to branch protection gating:

### Step 1: Reviewer Normalizers (`src/normalizers/`)

Transform heterogeneous reviewer outputs collected from GitHub into uniform `NormalizedFinding` and `ReviewerExecutionRecord` structures:

1. **`src/normalizers/coderabbit.ts`**:
   - Detect neutral check runs caused by rate limits and flag as `RATE_LIMITED`.
   - Parse inline review comments and map severity tags (`critical`, `major`, `minor`).
   - Track thread resolution status from GraphQL thread metadata.
2. **`src/normalizers/sourcery.ts`**:
   - Parse severity badges (`High`, `Medium`, `Low`) from comment markdown.
   - Detect `Addressed in [sha]` comment markers and match against commit history.
3. **`src/normalizers/codex.ts`**:
   - Extract JSON summary markers (`<!-- codex-review-state:v1 {...} -->`).
   - Compare `commit_sha` against `pull_request.head.sha` to mark non-head evaluations as `STALE`.
4. **`src/normalizers/copilot.ts`**:
   - Ingest reviews from `copilot-pull-request-reviewer[bot]`.
   - Verify that `review.commit_id` matches `pull_request.head.sha`.
   - Parse readiness assessments and inline thread comments.
5. **`src/normalizers/generic-checks.ts`**:
   - Ingest CI check runs (`runner / test`, `runner / codeql`, `runner / coverage`, `runner / actionlint`).
   - Map check conclusions to standard pass/fail assertions.

### Step 2: Deterministic Policy Evaluator (`src/policy/`)

Evaluate the normalized snapshot against repository policy using pure functions with zero network calls:

1. **`src/policy/risk-tier.ts`**:
   - Match changed pull request file paths against configured glob patterns in `approval.risk`.
   - Apply the strictest-matching-tier-wins rule (defaulting to strictest baseline tier on unmatched paths).
   - Resolve `canAutoApprove`, `requiresHumanReview`, and verification effort level (`lite`, `balanced`, `max`).
2. **`src/policy/evaluator.ts`**:
   - Evaluate the 8 core conditions:
     1. Required CI checks reported `success`.
     2. Required reviewers completed review.
     3. No unresolved blocking or high-severity review threads exist.
     4. No active `CHANGES_REQUESTED` review decision exists.
     5. All reviewer evaluations evaluated the current `pull_request.head.sha`.
     6. Snapshot state fingerprint remains identical.
     7. Zero runtime verification errors occurred.
     8. Custom repository constraints satisfied.
   - Output structured verdict:
     - `PASS`: All 8 conditions satisfied.
     - `PENDING`: Required check or reviewer in progress, or rate-limited.
     - `FAIL`: Unresolved blocking finding, active changes requested, or failed check.
     - `STALE`: Outdated commit evaluated or race condition detected.
     - `ERROR`: Collector failure or invalid configuration.

### Step 3: Publisher Layer (`src/publisher/`)

Publish verification outcomes back to GitHub using the GitHub Checks API as the sole authoritative check gate (with no legacy Commit Status API fallback, per [ADR 0002](adr/0002-authoritative-status-check-vs-pr-approval.md)):

1. **`src/publisher/checks-api.ts` and `src/publisher/checks-formatter.ts`**:
   - Publish the authoritative GitHub Checks API check run named `merge-verdict` (`POST /repos/{owner}/{repo}/check-runs` with `checks: write` permission) bound to `pull_request.head.sha`.
   - Map verdicts to GitHub Checks API status and conclusion states:
     - `PASS` -> `status: completed, conclusion: success`
     - `PENDING` -> `status: in_progress, conclusion: null`
     - `FAIL` -> `status: completed, conclusion: failure`
     - `STALE` -> `status: completed, conclusion: action_required`
     - `ERROR` -> `status: completed, conclusion: failure`
   - Include structured Markdown summary table detailing check conclusions, reviewer statuses, and unresolved findings.
2. **`src/publisher/approval-provider.ts`**:
   - Implement `ApprovalProvider` abstraction:
     - `github_copilot`: Checks for active Copilot approval on `head_sha`.
     - `github_app`: Submits `APPROVE` review via GitHub App identity when eligible.
     - `none`: Withholds PR review submission, relying solely on the authoritative `merge-verdict` check run.

### Step 4: Standalone Action Packaging (`action.yml` and Bundler)

Package the TypeScript engine into a self-contained GitHub Action:

1. **Action Manifest (`action.yml`)**:

   ```yaml
   name: "Merge Verdict"
   description: "Automated, evidence-based pull request verification and approval engine"
   author: "Gordon Pham-Nguyen"
   inputs:
     github-token:
       description: "GitHub token for API access"
       required: true
       default: "${{ github.token }}"
     config-path:
       description: "Path to repository verification policy file"
       required: false
       default: ".github/merge-verdict.yml"
   outputs:
     verdict:
       description: "Terminal verdict (PASS, PENDING, FAIL, STALE, ERROR)"
     summary:
       description: "Markdown evaluation summary"
   runs:
     using: "node24"
     main: "dist/index.js"
   ```
2. **Bundler Configuration (`tsup`)**:
   - Add `tsup` dev dependency to bundle `src/action/index.ts` and inlined GraphQL queries into a single standalone file: `dist/index.js`.
   - Add build recipe to `Justfile`: `just build`.
   - Check in or publish `dist/index.js` as part of the action distribution.

---

## 4. Dogfooding Guide (Running in this Repository)

Once the four MVP steps are in place, dogfooding Merge Verdict in `gordonpn/merge-verdict` proceeds in staged rollout phases (`#73` -> `#74` -> `#76`) across three components:

### A. Repository Policy File (`.github/merge-verdict.yml`)

Commit this file to the default branch (`main`). During initial advisory dogfooding (`#73`), set `providers: ["none"]` so Merge Verdict publishes the `merge-verdict` check run without emitting automated pull request approvals until validation is complete:

```yaml
required_checks:
  - "runner / test"
  - "runner / codeql"
  - "runner / coverage"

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

approval:
  required_check: merge-verdict
  providers:
    - none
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
        - "src/**"
      automated_approval: additional_review
      require_human_review: true
      effort: max
```

`runner / actionlint` is omitted from `required_checks` because `.github/workflows/reviewdog.yml` is path-scoped to workflow and Actionlint configuration files and skips fork pull requests (`if: github.event.pull_request.head.repo.full_name == github.repository`), leaving the check absent on unrelated PRs or `skipped` on forks (`evaluatePolicy` treats `skipped` conclusions as `CHECK_FAILED` unless explicitly permitted via runtime `permittedCheckConclusions`). Required Biome linting runs unconditionally on all pull requests inside `runner / test` via `just lint`.

After initial advisory validation passes, update `approval.providers` to `["github_copilot"]` (or `["github_app"]`) when ready to enable formal PR approval reviews on eligible risk tiers.

### B. Action Workflow File (`.github/workflows/merge-verdict.yml`)

Roll out the workflow in two stages:

1. **Phase 1: Advisory Manual Dispatch (`#73`)**:
   Start with a manual `workflow_dispatch` trigger and `cancel-in-progress: false` so initial runs against open pull requests can be inspected without cancelling active check-run publications.
2. **Phase 2: Automatic Event Triggers (`#74`)**:
   Enable automatic triggers on pull request activity, reviewer comments, and CI completion once advisory verification is validated:

```yaml
name: merge-verdict

on:
  workflow_dispatch:
    inputs:
      pr_number:
        description: "Pull request number to evaluate"
        required: true
        type: number
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  pull_request_review:
    types: [submitted, dismissed]
  pull_request_review_comment:
    types: [created, edited, deleted]
  issue_comment:
    types: [created, edited, deleted]
  check_run:
    types: [completed]
  workflow_run:
    workflows: ["CI", "CodeQL"]
    types: [completed]

concurrency:
  group: merge-verdict-${{ github.event.inputs.pr_number || github.event.pull_request.number || github.event.workflow_run.pull_requests[0].number || github.event.check_run.pull_requests[0].number || github.sha }}
  cancel-in-progress: false

jobs:
  verify:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
      checks: write
      actions: read
    steps:
      - name: Checkout trusted verifier
        uses: actions/checkout@v4
        with:
          ref: ${{ github.base_ref || github.event.repository.default_branch }}
          path: .verifier

      - name: Setup Node.js
        uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7
        with:
          node-version: 24.11.0

      - name: Run Merge Verdict
        uses: ./.verifier
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          config-path: .github/merge-verdict.yml
```

### C. Branch Protection Configuration (`#76`)

After validating live check-run behavior across passing, pending, and failing pull requests (`#75`), configure GitHub branch protection or repository ruleset on `main` (`#76`):

1. Require status checks to pass before merging.
2. Add the `merge-verdict` check run (GitHub Checks API) as a mandatory required status check.
3. Require branches to be up to date before merging.

---

## 5. Adoption Guide for External Repositories (e.g. SnapTally)

To adopt Merge Verdict in another repository such as `gordonpn/snaptally`:

### A. Configure Repository Permissions

Ensure GitHub Actions has the necessary permissions in repository settings (`Settings -> Actions -> General -> Workflow permissions`):

- Read and write permissions enabled, or explicit job permissions (`contents: read`, `pull-requests: write`, `checks: write`) configured in the workflow.

### B. Add the Workflow (`.github/workflows/merge-verdict.yml`)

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
    types: [opened, synchronize, reopened, ready_for_review]
  pull_request_review:
    types: [submitted, dismissed]
  pull_request_review_comment:
    types: [created, edited, deleted]
  issue_comment:
    types: [created, edited, deleted]
  check_run:
    types: [completed]
  workflow_run:
    workflows: ["CI", "Lint"]
    types: [completed]

concurrency:
  group: merge-verdict-${{ github.event.inputs.pull_request_number || github.event.pull_request.number || github.event.workflow_run.pull_requests[0].number || github.event.check_run.pull_requests[0].number || github.sha }}
  cancel-in-progress: true

jobs:
  verify:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
      checks: write
      actions: read
    steps:
      - name: Setup Node.js
        uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7
        with:
          node-version: 24.11.0

      - name: Run Merge Verdict
        uses: gordonpn/merge-verdict@v1
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          pull-request-number: ${{ github.event.inputs.pull_request_number }}
```

### C. Privileged Execution Path for Fork Pull Requests

For fork contributions and Dependabot PRs under default GitHub security settings, `pull_request` workflows execute with a read-only token and cannot write check runs or submit PR reviews. Note that GitHub's default public-repository Actions execution policy blocks `pull_request_target` at startup (`startup_failure` with zero jobs) unless explicitly overridden in repository Actions settings.

- Public repositories keeping the default Actions policy should omit `pull_request_target` and refresh fork PRs via collaborator `issue_comment` or `workflow_dispatch` (the optional webhook relay dispatches only for `pull_request_review_thread` resolved or unresolved events, not `pull_request` lifecycle events or fork pushes).
- Repositories that explicitly override the Actions execution policy to permit `pull_request_target` must follow the base-only `pull_request_target` pattern documented in `docs/security.md`.
- Never check out or execute code from the untrusted fork PR branch inside a privileged runner.
- The verifier executes purely against collected API payloads while checking out only the trusted base branch.

### D. Add Policy File (`.github/merge-verdict.yml`)

Configure the target repository's required reviewers and CI checks matching its tooling:

```yaml
required_checks:
  - "test"
  - "lint"
  - "typecheck"

required_reviewers:
  - coderabbitai
  - sourcery-ai
  - chatgpt-codex-connector

allow_advisory_exemptions: true
rate_limit_timeout_minutes: 30

approval:
  required_check: merge-verdict
  providers:
    - github_copilot
```

---

## 6. End-to-End Verification Scenarios

To confirm that the MVP is operating correctly:

1. **Passing PR Path**:
   - Create a pull request changing a documentation file.
   - Automated reviewers (CodeRabbit, Sourcery) review and report no blocking issues.
   - Required CI checks complete successfully.
   - Workflow executes and posts a green `merge-verdict` check run with conclusion `success`.
   - PR is unblocked for merge.
2. **Blocking Finding Path**:
   - Reviewer reports a `BLOCKER` or `HIGH` finding in an unresolved inline thread.
   - Workflow executes and posts `merge-verdict` with conclusion `failure`, listing the unresolved finding and file link in the summary table.
   - PR merge is blocked by branch protection.
3. **Stale Evaluation Path**:
   - A developer pushes a new commit to the pull request.
   - Reviewer evaluations on older commits are detected as stale (`isFresh: false`).
   - Workflow posts the `merge-verdict` check run with `status: in_progress` and `conclusion: null` while reviewers are still running (or `conclusion: action_required` when terminal `STALE`), withholding approval until reviewers re-evaluate the head commit.

---

## 7. Post-MVP Enhancements (Deferred Past Initial Deployment)

The following capabilities are deliberately excluded from the initial deployment:

1. **Edge Webhook Bridge (Cloudflare Worker)**:
   - Not required for standard workflows because resolving a thread is almost always accompanied by a new commit or an explanatory comment, which natively trigger GitHub Actions.
2. **Semantic LLM Escalation**:
   - Deterministic verification handles all definitive passes and failures without incurring external API token costs or prompt injection risks.
3. **Dedicated GitHub App Credentials**:
   - The reusable Action executes under workflow `GITHUB_TOKEN`, eliminating the operational overhead of generating and rotating private keys during initial adoption.

---

## 8. Optional Webhook Relay Bridge (`pull_request_review_thread`)

GitHub Actions does not natively trigger on `pull_request_review_thread` events. When zero-comment thread resolution or unresolution must immediately re-evaluate a pull request, deploy the optional Cloudflare Worker entrypoint at [worker.ts](../src/bridge/worker.ts) (exported as both default and named `bridgeWorker`).

### A. Worker Entrypoint and Behavior

`bridgeWorker.fetch(request, env, ctx)` validates incoming requests fail-closed:

1. Rejects non-`POST` requests with HTTP `405`.
2. Returns HTTP `500` when required bindings are missing or invalid, including a `WORKFLOW_ID` of `.` or `..`, before debounce or dispatch.
3. Rejects missing or malformed `X-Hub-Signature-256` before reading the body. Streams at most 1 MiB (1,048,576 bytes), independent of `Content-Length`, returning an empty HTTP `413` when exceeded. `readVerifiedWebhookBody` verifies HMAC over these exact bytes (empty HTTP `401` on failure), then the handler parses those same bytes without rereading the request.
4. Ignores events other than `pull_request_review_thread` and actions other than `resolved` or `unresolved` with HTTP `200`.
5. Validates `repository.full_name`, `repository.default_branch`, `pull_request.number`, and `pull_request.head.sha` (HTTP `400` on invalid payloads), then enforces `ALLOWED_REPOSITORIES` (HTTP `403` when restricted).
6. Coalesces rapid bursts per repository and PR inside the configured debounce window via `createDebouncer`, passes the completion promise to `ctx.waitUntil`, returns HTTP `202`, and dispatches `POST /repos/{owner}/{repo}/actions/workflows/{workflowId}/dispatches` with `ref: defaultBranch` and `inputs: { pull_request_number: String(prNumber) }`.

### B. Environment Variables and Secrets

The application ceiling is fixed and may reject otherwise valid larger GitHub events. Configure any additional ingress body-size, request-duration and rate limits for the actual deployment; platform limits are separate from this byte ceiling. A byte cap does not bound time spent waiting for a slow stream or aggregate concurrent traffic. No deployed ingress limits or live relay behavior are established by local tests.

| Variable                | Required | Default             | Purpose                                                                                                                               |
| :---------------------- | :------- | :------------------ | :------------------------------------------------------------------------------------------------------------------------------------ |
| `GITHUB_WEBHOOK_SECRET` | Yes      | None                | Secret used to verify `X-Hub-Signature-256` webhook signatures.                                                                       |
| `GITHUB_DISPATCH_TOKEN` | Yes      | None                | Fine-grained token or GitHub App installation token with `Actions: write` to trigger `workflow_dispatch`.                             |
| `ALLOWED_REPOSITORIES`  | No       | Unset (all allowed) | Comma-separated `owner/repo` allowlist matched case-insensitively. Empty, whitespace-only, or comma-only values also allow all.       |
| `WORKFLOW_ID`           | No       | `merge-verdict.yml` | Target workflow filename or numeric workflow ID without slashes or whitespace; must not equal `.` or `..`.                            |
| `DEBOUNCE_WINDOW_MS`    | No       | `5000`              | Positive integer debounce window in milliseconds (`1` to `25000`, keeping dispatch within Cloudflare's 30s `ctx.waitUntil` lifetime). |

### C. GitHub Webhook Configuration

Configure a GitHub App or repository webhook pointing to the deployed worker URL:

- **Content type**: `application/json`
- **Secret**: Matches `GITHUB_WEBHOOK_SECRET`
- **Subscribed events**: `Pull request review thread` (`pull_request_review_thread`)
- **Target workflow**: Must define `on.workflow_dispatch.inputs.pull_request_number` on the repository default branch (see [.github/workflows/merge-verdict.yml](../.github/workflows/merge-verdict.yml))

Live Cloudflare Worker provisioning, secret binding, and end-to-end webhook latency testing remain external operational steps outside this repository package.

The relay requests a refresh by PR number, not a verdict pinned to the webhook's
head SHA. The Action fetches current PR state before evaluation. The webhook head
is retained for process-local coalescing and the acceptance response, but is not
an input to `workflow_dispatch`. This does not satisfy a deployment contract that
requires the triggering SHA in dispatch inputs.

Debouncing uses the fixed-window and shared completion promise contract documented
in [the debouncer guide](bridge-debouncer.md). Three-event bursts retain the latest
received head and default branch. Updating the cached configuration creates a new
handler; timers and `waitUntil` promises already held by the old handler continue
using its captured configuration. Process termination can still lose queued work.
The outgoing request aborts after four seconds so a stalled API call cannot hold
later dispatch windows indefinitely. The maximum 25-second window leaves the
four-second request budget and one second of scheduling headroom. Prior queued
windows can still delay dispatches under sustained traffic, so this does not
guarantee completion within the background lifetime. No retry, durable delivery, or ten-second hosted
delivery guarantee is established by unit tests.
