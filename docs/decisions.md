# Implementation Decisions Log

This document records non-obvious engineering and implementation decisions made in Merge Verdict, ordered newest first. Major architectural decisions that are expensive to reverse are promoted to formal Architecture Decision Records under `docs/adr/`.

## 2026-12-09: Omit pull_request_review_comment from the repository workflow

- Decision: Remove `pull_request_review_comment` from `.github/workflows/merge-verdict.yml` (`on:` triggers and `jobs.resolve-head.if`), while keeping `pull_request_review_comment` validation intact in `src/action/index.ts` and `tests/action/index.test.ts` for custom workflows.
- Rationale: Resolving multiple inline review threads emits rapid `pull_request_review_comment` bursts on the same head SHA. Because GitHub Actions retains at most one active job and one pending job per concurrency group, queuing three or more runs evicts intermediate pending `runner / merge-verdict` jobs as `cancelled` on the PR commit and leaves GitHub reporting `mergeStateStatus: UNSTABLE` even when `merge-verdict` passes, while also consuming installation API rate limits in `resolve-head`.
- Accepted trade-offs: Inline review comment creation, edits, or deletions alone no longer auto-trigger `.github/workflows/merge-verdict.yml`; re-evaluation happens on commits, `pull_request_review`, collaborator `issue_comment`, `workflow_run`/`check_run` completions, `workflow_dispatch`, or the optional webhook relay for `pull_request_review_thread`.
- Rejected alternatives: Auto-deleting superseded cancelled runs at the end of `evaluate` requires escalating `evaluate` from `actions: read` to `actions: write`, weakening least privilege; keeping `pull_request_review_comment` in the repository workflow preserves the burst cancellation and rate-limit issue.
- Evidence: `tests/action/workflow.test.ts` verifies the absence of `pull_request_review_comment` in `.github/workflows/merge-verdict.yml` and updated `jobs.resolve-head.if` gates, while existing `tests/action/index.test.ts` coverage preserves runtime validation.

## 2026-12-05: Omit pull_request_target from the public-repository workflow

- Decision: Remove `pull_request_target` from `.github/workflows/merge-verdict.yml` and keep the pinned trigger set to `workflow_dispatch`, `pull_request_review`, `pull_request_review_comment`, `issue_comment`, `check_run`, and `workflow_run`.
- Rationale: GitHub's default public-repository Actions execution policy blocks `pull_request_target` at startup (`startup_failure` with zero jobs) unless overridden in repository settings. Omitting `pull_request_target` restores automatic evaluation on eligible same-repository `workflow_run` and `check_run` completions while preserving trusted default-branch execution with `checks: write`.
- Accepted trade-offs: New pushes wait for eligible same-repository `workflow_run` or `check_run` completions rather than running immediately on `synchronize`, and fork PRs, draft PRs, path-filtered or skipped CI, and `ready_for_review` or `reopened` transitions without new completions rely on collaborator `issue_comment` or `workflow_dispatch` (while the optional webhook relay dispatches only for `pull_request_review_thread` resolved or unresolved events).
- Rejected alternatives: Retaining `pull_request_target` and overriding the repository policy weakens the default public-repository control; switching to unprivileged `pull_request` lacks `checks: write` and cannot publish `merge-verdict` check runs or approvals for fork PRs.
- Evidence: Workflow contract tests assert both the absence of `pull_request_target` and the exact sorted trigger set; `actionlint` validates the updated workflow definition.
- Origin: [Option B workflow trigger adjustment](https://github.com/gordonpn/merge-verdict/issues/74), [remove pull_request_target PR](https://github.com/gordonpn/merge-verdict/pull/295).

## 2026-12-04: Reject dot-segment workflow identifiers

- Decision: Reject workflow ids `.` and `..` from dispatcher options and Worker bindings before enqueueing or fetching. Filenames and numeric ids that contain other dots stay valid.
- Rationale: `encodeURIComponent` leaves dots unchanged, so `/actions/workflows/../dispatches` normalizes to `/actions/dispatches` after the webhook has already returned HTTP 202.
- Rejected alternatives: Percent-encoding dots would also change valid filenames such as `merge-verdict.yml`. Checking the normalized URL after `fetch` would still enqueue a request to the wrong endpoint.
- Evidence: Dispatcher tests reject `.` and `..`, including surrounding whitespace, without calling fetch. Worker tests return HTTP 500 without `waitUntil` or fetch. The default filename and a numeric id still target the exact dispatch endpoint and payload.
- Origin: [Dot-segment workflow identifiers](https://github.com/gordonpn/merge-verdict/issues/187).

## 2026-12-02: Count distinct quorum members within independent fallback pools

- Decision: Count each reviewer once per fallback pool, including waived stale completions, and keep pools independent. Only the members consumed to satisfy `minCompleted` add to `exemptedReviewerIds` or `appliedWaivers`, while every configured group member stays subject to Condition 3 findings and Condition 4 blocking verdicts.
- Rationale: Counting a waived stale completion twice allowed an unmet pool to pass, and eager exemption recording hid unconsumed deficits or unrelated failures.
- Rejected alternatives: Rejecting reviewer reuse across pools changes the pooled configuration semantics. Hiding findings or `CHANGES_REQUESTED` from non-consumed group members creates a bypass.
- Evidence: Regression tests reproduce double-counted waiver passes, overlapping pool ordering, minimal exemption consumption, and unrecoverable `FAILED` precedence.
- Origin: [Fallback reviewer groups](https://github.com/gordonpn/merge-verdict/issues/206).

## 2026-12-04: Reject non-canonical workflow dispatch pull request numbers

- Decision: Accept a dispatch pull request number only when its raw spelling is the canonical decimal form. Do not trim the `pull-request-number` action input, `inputs.pull_request_number`, or `client_payload` strings before that check. Keep accepting positive safe integer payload fields such as `pull_request.number`. Leave the workflow concurrency expression unchanged.
- Rationale: The concurrency group is fixed from the raw `workflow_dispatch` input before job steps run. Trimming `" 42"` or `"42 "` selects pull request 42 on a different group from an automatic event, so both runs can publish. `"042"` already fails closed. The bridge sends `String(prNumber)`, which is already canonical.
- Rejected alternatives: Rewriting the group expression cannot move a run that has already been grouped, and that workflow file is owned by a separate open change. Canonicalizing the input in the action would still publish on the non-canonical group.
- Evidence: Action tests lock `" 42"`, `"42 "`, `"42"`, and `"042"` for the action input and for dispatch payload strings, and a runtime case shows a padded input does not collect or publish.
- Origin: [Non-canonical dispatch numbers](https://github.com/gordonpn/merge-verdict/issues/279).

## 2026-12-02: Pair quota evidence and distinguish long-window rate limits

- Decision: Prefer eligible quota comments over generic check text and pair the selected artifact with its own timestamp, retaining current-head check provenance. Classify generic usage-limit and budget prose conservatively as `burst` and honor explicit short retries. Allow a bounded `long_window_rate_limit_timeout_minutes` override when `rateLimitWindow` is `long_window`.
- Rationale: Mixing a newer diagnostic with an older timestamp could shorten the configured wait, while generic budget wording could misclassify a short cooldown as an immediate quota lockout.
- Rejected alternatives: Combining timestamps from separate artifacts or silently reducing timeout defaults weakens the evidence boundary.
- Evidence: Regression tests reproduce edited persistent timestamps, ignored newer quota comments, non-head Codex timestamps, and short-retry classification. Coverage checks retain existing thresholds.
- Origin: [Long-window rate-limit timeouts](https://github.com/gordonpn/merge-verdict/issues/206).

## 2026-12-04: Reject reviewer group names that match another group's joined members

- Decision: Reject configuration when an explicit reviewer group name equals, case-insensitively, another group's joined members. Joined members are the reviewers after exact deduplication, default sort, and comma join. A group may still use a name equal to its own joined members.
- Rationale: An unnamed group uses that joined string as its reason subject. Reusing it as another group's name makes condition reasons ambiguous. Comparing every group's joined members, not only unnamed groups, matches the rule that names must not equal another group's joined members.
- Rejected alternatives: Changing evaluator subject formatting would alter existing reason identities. Exact-case comparison would diverge from the duplicate-name check. Limiting the check to unnamed groups would still allow a name to equal a named group's joined members.
- Evidence: Config parse tests cover the colliding unnamed pair, case-insensitive and sorted member order, a named group's joined members, and unique names that do not collide.
- Origin: [Reviewer group subject collision](https://github.com/gordonpn/merge-verdict/issues/278).

## 2026-11-30: Bound large comment histories and update the trusted publisher pin

- Decision: Keep the comment-list subprocess buffer at 32 MiB and update the workflow's immutable publisher checkout to the committed buffer fix. Responses above that bound fail before the publisher's separate comment or provenance creation; upstream may already have posted its persistent review.
- Rationale: The existing large-history regression fails with `ENOBUFS` when run against the old pinned publisher, proving that a source fix without a checkout update leaves the hosted failure intact. The test asserts the emitted file exceeds 1 MiB and that the child process launches successfully.
- Rejected alternatives: Streaming arbitrary histories changes the collection and resource-bound contract beyond this bounded regression fix. An unbounded subprocess buffer removes the explicit memory limit; no evidence requires that expansion.
- Origin: [Publisher buffer maintenance](https://github.com/gordonpn/merge-verdict/pull/199).

## 2026-11-30: Keep checkout assertions local and fail closed

- Decision: Require an expected repository, compare complete supported GitHub origin URLs, validate supplied commit pins, and force untracked-file inspection. Keep remote fetching outside the assertion and require callers to refresh trusted remote-tracking refs first.
- Rationale: Substring origins and ignored malformed pins can falsely accept the wrong checkout. Git display preferences must not hide dirty files. A local assertion should not unexpectedly perform authenticated network work or mutate refs.
- Rejected alternatives: Anchoring only the repository suffix still permits an attacker-controlled host with the expected path; new flags would break the existing positional interface; implicit network fetching adds authentication and mutation requirements to a read-only check.
- Evidence and limits: Temporary-repository tests reproduce spoofed origin, hidden untracked file, and malformed-pin bypasses. The script validates local metadata, not remote freshness or a repository's configured default branch.
- Cleanliness boundary: Reject assume-unchanged and skip-worktree index entries rather than clear their flags or silently trust hidden contents. Inspect initialized submodule dirtiness despite ignore configuration. Sparse checkouts are unsupported; Git-ignored files and uninitialized submodules are explicitly outside this check.
- Origin: [Checkout assertion requirement](https://github.com/gordonpn/merge-verdict/issues/196), [assertion pull request](https://github.com/gordonpn/merge-verdict/pull/197).

## 2026-11-30: Bound Sourcery owner resolution to complete repository coordinates

- Decision: Require both owner and repository name before applying the Sourcery repository-owner resolution exception. Use the latest acknowledgement from Sourcery or the owner, ignoring untrusted comments without mutating the caller's comment order.
- Rationale: An empty repository name previously allowed an owner override despite incomplete coordinates. The untrusted-author exclusion was untested, reducing project coverage. Selecting the first acknowledgement also allowed an old SHA to shadow a newer trusted acknowledgement; using the latest one preserves both corrected ancestry and later unproven evidence.
- Rejected alternatives: Adding collaborator permission lookups would expand the explicitly owner-based policy and exported inputs; weakening coverage thresholds would leave the trust boundary unverified.
- Evidence and limits: Missing and malformed coordinate cases, trusted and untrusted author controls, existing rebase cases and full coverage checks exercise the boundary. Ancestry membership and owner resolution are policy evidence, not proof of a behavioral fix; organization members do not receive an owner exception.
- Origin: [Sourcery resolution contract](https://github.com/gordonpn/merge-verdict/issues/194), [review maintenance](https://github.com/gordonpn/merge-verdict/pull/195).

## 2026-11-28: Enable PR-Agent inline key-issue threads and resolved-thread reconciliation

- Decision: Set `PR_REVIEWER.INLINE_KEY_ISSUES: "true"` and `PR_REVIEWER.MAX_PREVIOUS_FINDINGS_CHARS: "8000"` in `.github/workflows/pr-agent.yml`, leaving `src/normalizers/pr-agent.ts`, `src/policy/evaluator.ts`, and Condition 3 unchanged (no same-head reconciliation path).
- Rationale: Publishing key issues as inline review threads allows maintainers to resolve addressed or false-positive threads (including optional explanatory replies) so PR-Agent v0.50.0 injects them into the next `/review` prompt as `DISMISSED` prior-finding context. Persisted finding state in `<!-- pr-agent-review-state:v1 -->` records only `ACTIVE` or `RESOLVED`, and the Merge Verdict normalizer clears a concern only for `RESOLVED` or `FIXED`. Because upstream `reconcile_review_findings` permits resolution only when a complete `/review` runs at a new head commit (`previous_head_sha != head_sha`), resolving a thread and rerunning `/review` on the same head leaves prior findings `ACTIVE` and keeps both the `merge-verdict` check run and PR approval blocked until a new commit is pushed and reviewed cleanly. Restoring `MAX_PREVIOUS_FINDINGS_CHARS: "8000"` provides bounded prior-finding and thread-resolution prompt context across pushes (accepting up to 8000 chars of prior `ACTIVE` prose in prompts, mitigated by `PR_REVIEWER.EXTRA_INSTRUCTIONS`), while findings that cannot map to a diff line still fall back to the review summary.
- Rejected alternatives: Relaxing Condition 3 in `src/normalizers/pr-agent.ts` or `src/policy/evaluator.ts`, or adding a same-head reconciliation path, weakens blocking guarantees across runs; keeping `MAX_PREVIOUS_FINDINGS_CHARS: "0"` starves cross-push reconciliation context (`render_previous_findings` returns empty when `<= 0`); switching to a custom fork or external state store adds unnecessary maintenance.
- Evidence and limits: Verified against pinned `pr-agent@v0.50.0` source (`pr_reviewer.py`, `review_finding_state.py`); live hosted cross-push reconciliation remains pending reference-PR evidence under Issue #165. Because `PR Agent Action` posts inline threads inside the container before `scripts/publish-pr-agent-review.ts` checks `HEAD_SHA`, a prior-head run finishing after a new push can still leave an outdated unresolved thread blocking Condition 3 (`UNCLASSIFIED_UNRESOLVED_THREADS`) until resolved.
- Origin: [Issue #165](https://github.com/gordonpn/merge-verdict/issues/165).

## 2026-11-28: Preserve concerns when DeepSeek verdicts conflict

- Decision: Keep a conflicting current-head review failed while parsing its material findings with the existing blocking-verdict defaults. Prefer qualifying current-head reviews before stale submissions, and match bold verdict values without stripping code or strike delimiters.
- Rationale: Dropping findings from a failed optional reviewer removes concerns from the policy's existing all-reviewer finding checks. Conservative parsing retains explicit severity and keeps concerns unresolved without changing optional-reviewer policy.
- Rejected alternatives: Broadening the global policy for all optional reviewer statuses changes unrelated adapters; discarding findings or selecting an earlier approval loses current review evidence.
- Evidence and limits: Regression tests reproduce code-span approval, consumed labeled bold values, stale selection, prose section lookup, list continuations and an optional conflicting review containing a HIGH finding. These tests do not establish hosted recognition of an unmerged normalizer.
- Origin: [Bold verdict normalization](https://github.com/gordonpn/merge-verdict/issues/190), [normalizer review](https://github.com/gordonpn/merge-verdict/pull/191).

## 2026-11-26: Bound relay dispatch request lifetime

- Decision: Abort a GitHub workflow-dispatch request after four seconds using the runtime's `AbortSignal.timeout` API. Preserve rejection through the existing completion promise and `ctx.waitUntil`.
- Rationale: A stalled fetch otherwise prevents later windows for the same PR from dispatching. Four seconds leaves one second of scheduling headroom after the maximum 25-second debounce window within the 30-second background lifetime. This bounds one request without introducing a new dependency or retry policy.
- Rejected alternatives: Leaving network duration unbounded permits indefinite queue stalls; a custom timer duplicates a native API; automatic retries add requests and can exceed the background lifetime.
- Evidence and limits: A regression test reproduces the missing signal, verifies the four-second budget and rejection propagation. Prior serialized windows can still delay later dispatches under sustained traffic. Unit tests and Node consumers do not establish Cloudflare delivery or a hosted latency guarantee.
- Origin: [Optional relay](https://github.com/gordonpn/merge-verdict/issues/5), [worker component](https://github.com/gordonpn/merge-verdict/pull/181).

## 2026-11-26: Preserve bounded approval pagination across Link parameter variants

- Decision: Recognize the `next` relation independently of Link parameter order, optional whitespace, quoting, casing, and multiple relation tokens, while retaining the existing page cap and no-header overflow probe.
- Rationale: A present Link header with a missed next relation silently returned incomplete approval evidence. Regression tests reproduce six variants and assert exact returned review IDs, with negative relation-token controls. [RFC 8288](https://www.rfc-editor.org/rfc/rfc8288.html#section-2.1.1) requires case-insensitive registered relation comparison.
- Rejected alternatives: The installed Octokit pagination iterator uses the same restrictive relation pattern and would preserve the defect. Adding a Link parser dependency is unnecessary for relation detection; the adapter continues to request only its fixed GitHub endpoint and sequential page numbers.
- Origin: [Approval adapter review](https://github.com/gordonpn/merge-verdict/pull/182).

## 2026-11-26: Bound workflow-run resolver lookups before choosing a target

- Decision: Follow REST pagination up to the collector's existing limits of 10 pages and 1000 items. Return no target when a listing remains incomplete. Preserve the exported narrow client with optional page and response-link fields.
- Rationale: A first-page candidate does not prove uniqueness when another match can occur later. Installed Octokit 22.0.1 supports `paginate`, but the resolver accepts endpoint callables without Octokit's request metadata or pagination method. Keeping that contract avoids requiring a full SDK client solely to follow pages. API errors remain visible to callers.
- Rejected alternatives: Accepting the first match risks false uniqueness; unbounded pagination allows unlimited work; replacing the public client with an SDK-specific interface would break existing adapters. The collector's private pagination helper is coupled to its own error contract, so the resolver retains its existing absence result for bounded unresolved lookups.
- Evidence and limits: Regression tests reproduce missing later-page targets, cross-page ambiguity, incomplete page/item limits, and later-page failures. This is a library component; Action wiring and hosted refresh proof remain separate work.
- Origin: [Workflow-run resolution follow-up](https://github.com/gordonpn/merge-verdict/issues/169), [component pull request](https://github.com/gordonpn/merge-verdict/pull/183).

## 2026-11-23: Bind PR-Agent provenance to the comment write response

- Decision: Configure upstream's host-only local file sink for review output, validate its repository, PR number, and head SHA, publish that generated Markdown using an independently pinned publisher revision, and attest the ID and exact body returned by that write. Accept only provenance schema version 2. Order discovered check-linked and comment-triggered runs together before reading artifacts, preserving known check-linked runs beyond fallback scan limits. Unexpected discovery errors abort rather than accepting potentially older direct evidence.
- Rationale: The pinned action has no comment-ID output. Its file sink provides generated Markdown and PR identity before normal publishing. Searching shared-bot comments afterward can select a sibling workflow's text; recording our own posting response removes that selection boundary. The maintainer explicitly selected a separate comment per run to preserve upstream state reconciliation.
- Rejected alternatives: Adding a nonce after comment selection still authenticates the wrong selection; disabling normal publishing also disables the file sink and persistent state; adding an App or maintaining an upstream fork adds credentials or maintenance that this integration does not need.
- Verification: Publisher unit and CLI tests cover exact receipt binding, invalid or ambiguous generated output, posting failure, obsolete heads, later edits, and preserved active findings and incomplete reviews. Collector tests reproduce newer comment-triggered evidence being hidden by an older check URL. Hosted run `45112296411` on `5229766` published comment `7091653255` and artifact `14789624190`; schema 2 repository, PR, head, run, attempt, comment ID, and raw body digest matched. Ticket compliance was absent. The hosted state was partial, with excluded files, 33 active findings, and 10 resolved findings; replay through the normalizer remained `PENDING` with `CHANGES_REQUESTED`, so this does not establish completed state reconciliation.
- Limits: The trusted workflow, action runtime, checkout, runner, and local sink must remain trusted. A compromised publisher or workflow can forge evidence. The extra comment is intentional; fallback discovery remains bounded and expired or HTTP 410 artifacts are skipped before considering later candidates. Upstream reconciliation still decides whether findings are active or resolved. Existing schema version 1 artifacts no longer establish approval. Current-attempt verification is separate work tracked in [the run-attempt follow-up](https://github.com/gordonpn/merge-verdict/issues/173); schema 2 currently records but does not authenticate that field against run metadata.
- Origin: [Issue #165](https://github.com/gordonpn/merge-verdict/issues/165), [PR #167](https://github.com/gordonpn/merge-verdict/pull/167). The prior selection-based decision below is superseded for comment attribution.

## 2026-11-22: Authenticate PR-Agent workflow attribution and harden producer configuration

- Decision: Emit a workflow-bound `pr-agent-review-provenance` artifact in `.github/workflows/pr-agent.yml` recording `workflow_path`, `run_id`, `repository`, `pull_request_number`, `head_sha`, `comment_id`, and `body_digest`; verify that workflow run and artifact in `GitHubCollector` (with `actions: read` in `.github/workflows/merge-verdict.yml`); require verified provenance in `normalizePrAgentReviewer` whenever `prAgentProvenance` is supplied; and configure `PR_REVIEWER.REQUIRE_TICKET_ANALYSIS_REVIEW: "false"`, `PR_REVIEWER.NUM_MAX_FINDINGS: "10"`, and `PR_REVIEWER.MAX_PREVIOUS_FINDINGS_CHARS: "0"` in `.github/workflows/pr-agent.yml`.
- Rationale: All workflows using `GITHUB_TOKEN` share the `github-actions[bot]` login, so comment identity and markers alone cannot distinguish `.github/workflows/pr-agent.yml` from another workflow in the same repository. GitHub Actions binds workflow runs and artifacts to the originating workflow file path without needing a PR head checkout. Disabling PR-Agent's upstream ticket analysis prevents partial-milestone `Refs #...` tracking epics from creating false blockers while Merge Verdict checks issue links via `verification.require_issue_links`, raising `NUM_MAX_FINDINGS` avoids the 3-finding partial-run lockup in upstream PR-Agent, and disabling previous-finding prompt injection prevents stale finding prose from being echoed verbatim after fixes while keeping deterministic `finding_id` reconciliation intact.
- Rejected alternatives: Disabling `PERSISTENT_FINDING_STATE` or filtering bot findings in `src/normalizers/pr-agent.ts` (weakens fail-closed guarantees), or using `publish_as_check_run: true` (disables structured state tracking in upstream `PRReviewer`).
- Verification: Collector, normalizer, and bounded stdlib ZIP extraction unit tests verify verified matching, tampered body rejection, `unverified`/`unavailable` fail-closed handling, and PR-Agent check-run `appSlug` gating. Live workflow execution on PR #167 verified omitted ticket compliance and uploaded the `pr-agent-review-provenance` artifact.
- Trade-offs and failure modes: Renaming `.github/workflows/pr-agent.yml`, denying `actions: read`, missing artifacts, or later in-place edits of the comment body fail closed to `PENDING` without weakening finding capture. `createGitHubCollector` defaults `collectPrAgentProvenance` to `true`, whereas direct `GitHubCollector` callers default to `false`. Because upstream `pr-agent` posts via `GITHUB_TOKEN` without embedding a per-run cryptographic nonce, sibling workflows in the same repository that hold write permissions and race before `Record review provenance` remain outside single-workflow attribution guarantees unless PR-Agent runs under its own dedicated GitHub App.
- Origin: [Issue #165](https://github.com/gordonpn/merge-verdict/issues/165).

## 2026-11-22: Keep evidence fingerprints independent of timeout evaluation

- Decision: Preserve the evidence-only fingerprint and reevaluate time-dependent policy on each invocation using the snapshot's explicit collection time.
- Rationale: The Action already evaluates unconditionally. Equal evidence fingerprints can legitimately accompany different verdicts across a rate-limit timeout deadline.
- Rejected alternatives: Hashing collection time would invalidate evidence freshness on every collection. Adding storage or timers is unnecessary for this contract clarification; automatic refresh remains separate scheduling work.
- Verification: A regression computes real fingerprints before, at, and after the timeout, asserting identical fingerprints, exact verdicts and exemptions, and unchanged execution statuses.
- Origin: [Rate-limit timeout fingerprint contract](https://github.com/gordonpn/merge-verdict/issues/150).

## 2026-11-22: Preserve verdict severity while reading DeepSeek subsections

- Decision: Recognize numbered level-three material finding headings and keep each heading's supporting text together. Apply the adapter's existing verdict-derived severity and blocking rules.
- Rationale: Live reviewer output uses subsections where the collector previously returned no findings. Preserving the severity contract limits the change to recovering those findings and maintains existing policy behavior.
- Rejected alternatives: Inferring severity from arbitrary heading text would introduce a new interpretation contract beyond the observed parsing failure.
- Source: [DeepSeek subsection parsing](https://github.com/gordonpn/merge-verdict/issues/155).

## 2026-11-21: Standardize runtime and build baseline on Node.js 24 LTS

- Decision: Raise the package and build runtime baseline to Node.js 24 LTS (`>=24.11.0`, matching `tsup` 9's Node 24 floor), track `@types/node` on the `24.x` line while ignoring `>=25.0.0` in Dependabot, target `node24` in `tsup`, run CI/action workflows on Node.js 24, and run `just check-runtime` on `24.11.0` to verify standalone bundles at the declared floor. Supersedes the 2026-11-15 decision.
- Rationale: Aligning the package minimum with `tsup` 9 (`^24.11.0`) lets contributors build and test on the same Node 24 LTS line. GitHub's default Node runtime applies to JavaScript actions; this composite action invokes `node` from `PATH`, so callers must select Node.js `>=24.11.0` before invoking it. Allowing `24.x` type updates preserves type-definition fixes while blocking Node 25/26 APIs, and `check-runtime` on `24.11.0` verifies bundle compatibility at the floor.
- Trade-offs: Drops support for Node.js 22.x consumers, and `24.x` declarations can include minor APIs added after `24.11.0` until caught by `check-runtime` or tests.
- Rejected alternatives: Remaining pinned to Node 22.12.x (`@types/node <22.13.0`), or dropping `24.11.0` bundle verification in CI.
- Source: [#143](https://github.com/gordonpn/merge-verdict/issues/143), [#144](https://github.com/gordonpn/merge-verdict/pull/144).

## 2026-11-19: Require revision provenance for Codex quota classification

- Decision: Classify quota exhaustion only when the explicit Codex diagnostic shares a failed machine-readable state artifact bound to the current head SHA. Preserve blocking findings and stale-state precedence.
- Rationale: The observed quota-only conversation notice carries no commit identity. Pairing it with another artifact by timestamp can associate an older quota event with a genuine current execution error.
- Trade-offs: The observed separate notice continues to yield `FAILED` until the connector provides revision-bound evidence. The adapter accurately handles a combined diagnostic without inventing a completed review.
- Rejected alternatives: A time window joining independent summary and quota comments, or assuming all failed Codex runs after a quota notice are rate limited.
- Source: [Codex quota classification](https://github.com/gordonpn/merge-verdict/issues/126).

## 2026-11-15: Validate the minimum runtime separately from build tooling

- Decision: Keep the package runtime at Node.js 22.12.0, limit Node type declarations to the 22.12 series, and run existing standalone bundle checks on exactly 22.12.0 after CI builds with a supported contributor runtime.
- Rationale: The build tool requires a newer runtime; running it at the package minimum would test an unsupported toolchain rather than library compatibility. Matching declarations prevents newer Node APIs from silently entering source code.
- Trade-offs: Bundle smoke checks exercise exports and representative operations, not every possible runtime path or hosted GitHub behavior.
- Rejected alternatives: Raising the package runtime requirement to match tsup, or treating tests on the latest Node 22 release as evidence for 22.12.0.
- Source: [Runtime compatibility evidence](https://github.com/gordonpn/merge-verdict/issues/94).

## 2026-11-13: Bounded API retries, rate-limit backoff, and fail-closed pagination in GitHub collector

- Decision: Implement bounded exponential backoff, rate-limit handling, and fail-closed pagination safety caps (maximum 10 pages / 1000 items per collection at page size 100) across GraphQL and REST Octokit PR data collection calls.
- Rationale: Prevents unhandled crashes and API starvation during burst review activity while ensuring large PRs fail closed rather than exhausting runner memory.
- Rejected alternatives: Relying on default Octokit retries without explicit rate-limit backoff or max-page bounds.
- Source: [#34 Implement GitHub PR review state collector](https://github.com/gordonpn/merge-verdict/issues/34), [#46 Add bounded API retries and rate-limit backoff](https://github.com/gordonpn/merge-verdict/pull/46), [#51 Fail closed when pagination exceeds safety bounds](https://github.com/gordonpn/merge-verdict/pull/51)

## 2026-11-09: Repository configuration schema with base-branch isolation

- Decision: Define repository configuration (`.github/merge-verdict.yml`) with Zod schemas and enforce loading configuration strictly from the target base branch revision rather than the PR head branch.
- Rationale: Untrusted PR head branches must never be permitted to weaken path risk tiers, alter reviewer rules, or disable required status check policies.
- Rejected alternatives: Reading `.github/merge-verdict.yml` from the PR head commit, allowing inline workflow overrides.
- Source: [#20 Define repository policy configuration schema](https://github.com/gordonpn/merge-verdict/issues/20), [#41 Define domain schema and loader for repository configuration](https://github.com/gordonpn/merge-verdict/pull/41)

## 2026-11-08: Authoritative status checks vs PR approvals

- Decision: Establish the required status check (`merge-verdict` check run via Checks API) as the primary authoritative merge gate, and require a formal PR review with state `APPROVE` as a mandatory second output when eligible under the matched path risk tier.
- Rationale: Status checks are strictly bound to commit SHAs, are invalidated immediately upon new commits, and carry rich structured metadata, whereas PR approvals can persist across force pushes depending on repository settings.
- Rejected alternatives: Relying solely on formal PR approval as the merge gate, relying solely on legacy Commit Status API contexts without Checks API metadata.
- Source: [ADR 0002](adr/0002-authoritative-status-check-vs-pr-approval.md), [#32 Reconcile authoritative status check vs PR review approval](https://github.com/gordonpn/merge-verdict/issues/32), [#33 Establish authoritative status checks and memory authority rules](https://github.com/gordonpn/merge-verdict/pull/33)

## 2026-11-03: Pure TypeScript domain models with Zod validation

- Decision: Model reviewer findings, thread states, and PR snapshots using strict Zod schemas with immutable domain types decoupled from external runtime packages.
- Rationale: Decouples the core verdict policy engine from external provider payloads (CodeRabbit, DeepSeek, Sourcery, Copilot), allowing unit tests without network mocking.
- Rejected alternatives: Hand-rolled validation functions, raw untyped JSON parsing, coupling domain types directly to Octokit responses.
- Source: [#8 Define normalized review finding domain model](https://github.com/gordonpn/merge-verdict/issues/8), [#18 Implement Zod domain schemas for reviewer findings and PR snapshots](https://github.com/gordonpn/merge-verdict/pull/18)

## 2026-11-03: Actions-first hybrid architecture

- Decision: Adopt an Actions-first hybrid architecture executing a pure TypeScript library inside GitHub Actions with two-tier authentication (`GITHUB_TOKEN` and GitHub App token), deferring standalone webhook services until event latency requirements mandate them.
- Rationale: GitHub Actions provides zero-infrastructure operation, native secret management, and direct access to PR context with no ongoing cloud compute hosting costs.
- Rejected alternatives: Standalone 24/7 cloud service on Cloudflare Workers or AWS Lambda with persistent database and webhook queues.
- Source: [ADR 0001](adr/0001-actions-first-architecture.md), [#1 Define architecture for commit-scoped PR verification](https://github.com/gordonpn/merge-verdict/issues/1), [#16 Scaffold TypeScript project structure and task runner tooling](https://github.com/gordonpn/merge-verdict/pull/16)
