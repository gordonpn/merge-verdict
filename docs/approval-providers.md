# Standalone approval provider strategies

These strategies implement the provider boundary described by [ADR 0002](https://github.com/gordonpn/merge-verdict/blob/758195ef94e4b7bb74a02339223c708c323e4ad0/docs/adr/0002-authoritative-status-check-vs-pr-approval.md). They do not publish checks or integrate the publisher with the policy evaluator. The required `merge-verdict` check remains authoritative. This is a partial implementation of issue #36; risk resolution and publisher integration remain followup work.

Use `createApprovalProvider(provider, client).publish(input)` from `src/publisher/approval-provider.ts`. The factory supports `github_copilot`, `github_app`, and `none`. Supply repository identity, PR number, evaluated head SHA, verdict, explicit `pathEligible`, and the authoritative check report URL. Resolve eligibility and optional `resolvedEffort` (`Lite`, `Balanced`, `Max`) from protected-base policy before calling this module. An absent or false eligibility never authorizes an approval. The trusted caller remains responsible for full review-snapshot revalidation and authentic check report references.

## Result contract

Every result records `provider`, evaluated `headSha`, `approvalStatus`, and `countsTowardBranchProtection`. A review identifier is included for recognized approvals.

| approvalStatus          | Meaning                                                                                      |
| ----------------------- | -------------------------------------------------------------------------------------------- |
| `submitted`             | App returned an owned approval for the evaluated SHA                                         |
| `verified_existing`     | Latest submitted reviewer decision is an active approval for that SHA                        |
| `requested_pending`     | Optional Copilot request completed; no approval is asserted                                  |
| `skipped_by_policy`     | Verdict was not PASS or path eligibility was not explicitly true                             |
| `skipped_provider_none` | No review operation performed                                                                |
| `failed`                | Head moved, review unavailable, response not an approval, or HTTP 422 rejected the operation |

Recognition is `unknown` unless the optional trusted verifier provides actual evidence for this exact review and head. A positive result maps to `verified`; a negative result maps to `not_applicable`. Submission, Copilot identity, request completion, and passing verification do not establish that an approval satisfies a required review threshold. Recognition failure never asserts check success. Unexpected API errors propagate to the caller.

## Trusted client adapter contract

The adapter supplies authenticated GitHub operations; no Octokit instance, credentials, new dependency, or network transport is created by this module.

- `getHeadSha` reads the current PR head from GitHub. Strategies check it before writes and again before returning approval recognition. App reviews pass `commitId` explicitly. These checks reduce race windows but cannot make GitHub operations atomic.
- `listReviews` returns complete paginated, current review data with canonical authenticated author logins and submission timestamps. Missing pages, incomplete states, or untrusted PR text must not be supplied as review evidence. The latest submitted decision for a reviewer must be APPROVED on the evaluated SHA. Dismissed, stale, superseded, and malformed-date reviews are rejected conservatively. Pending drafts do not supersede submitted decisions.
- `submitApproval` must use the dedicated Merge Verdict App identity and submit `event: APPROVE` with the supplied `commitId` and body. It returns the actual GitHub review response. HTTP 422 is reported as `failed`; this module neither fails nor marks successful an authoritative check.
- `isOwnedReview` attests installation-specific ownership using trusted persisted review identifiers or equivalent authenticated provenance. A matching bot login alone is insufficient in production. Never claim ownership of unrelated Copilot or human reviews.
- `dismissReview` dismisses only the supplied owned approval. For non-PASS or ineligible inputs, the factory lists and dismisses prior owned approvals, without submitting or requesting a review. Failed dismissal propagates; callers must keep the authoritative gate blocking. The `none` provider also performs this cleanup on non-PASS or ineligible inputs. For eligible PASS inputs, `none` performs no network calls. It never submits or requests an approval.
- `requestCopilotReview` is optional and deployment-specific. Supply it only if a documented, supported, authenticated capability exists for the deployment. It must arrange review of the supplied current head, validate any head precondition, and honor the optional resolved effort or reject it explicitly. This repository assumes no GitHub REST endpoint or effort parameter exists. Without this capability, an absent Copilot approval returns `failed`; existing Copilot approvals can still be verified.
- `verifyBranchProtectionRecognition` is optional. It must establish whether the supplied active review ID on the supplied current head actually qualifies under repository review rules and settings, including reviewer eligibility and Code Owner constraints. Return `unknown` when evidence is incomplete. A configured review count or a bot approval response alone is insufficient.

## Octokit adapter

`createOctokitApprovalClient(octokit, options)` adapts the existing authenticated
Octokit client's pull request endpoints. `publishPullRequestApproval(provider,
client, input)` dispatches to the provider factory. Neither enables Action runtime
integration or establishes live branch-protection recognition.

Review lists are bounded to `maxReviewPages` (default 10), with 100 reviews per
page. An explicit next relation at the bound fails closed. Without Link headers,
a full final page requires one extra empty-page probe without a next relation to
establish completeness.
Link relation parameters may precede or follow other parameters, use optional
whitespace and quotes, and contain multiple case-insensitive relation tokens. Malformed review
payloads and truncated lists throw instead of supplying partial approval evidence.

Ownership requires an exact `expectedAuthor` match (default `merge-verdict[bot]`)
and an `isOwnedReview` callback returning true. Missing attestation authorizes no
dismissal. `dismissMessage` must be non-empty; `maxReviewPages` must be a positive
integer. Optional Copilot request and recognition hooks retain the trusted-client
requirements above.

## Lifecycle limits

Strategies are stateless. They do not serialize concurrent invocations, persist ownership, request retries, invalidate checks, resolve risk tiers, or revalidate the full review digest. A new blocking finding on an unchanged SHA still requires the bridge and publisher invalidation lifecycle. A head change after submission can leave an old-SHA review behind; the result is `failed` and the integration must perform owned-review cleanup. Use the factory for lifecycle dismissal; the strategy functions also suppress emission unless PASS and explicit eligibility are supplied.

---

## End-to-End Automated PR Approval Setup Guide

Follow this setup to move from status-check-only gating (`providers: [none]`) to automated pull request `APPROVE` reviews managed by Merge Verdict.

> Note: Runtime dispatch for `approval-token` in `action.yml` and `src/action/index.ts` is tracked in [#307](https://github.com/gordonpn/merge-verdict/issues/307). Until that runtime change lands on `main`, `runAction` only reads `github-token` and does not consume `approval-token`; keep `approval.providers: [none]` and omit `approval-token` until `#307` is merged.

### 1. Create and Install a Dedicated `merge-verdict` GitHub App

Create a GitHub App owned by your user or organization so automated approvals come from `merge-verdict[bot]` rather than the built-in Actions bot:

- **Permissions:**
  - Pull requests: **Read and write** (query review threads, submit `APPROVE` reviews, and dismiss stale owned approvals)
  - Checks: **Read and write** (publish the authoritative `merge-verdict` check run when using the App token for Checks API calls)
  - Commit statuses: **Read-only** (read external commit status evidence in `GitHubCollector`)
  - Contents: **Read-only** (load `.github/merge-verdict.yml` from the protected base branch)
  - Issues: **Read-only** (read top-level PR conversation comments in `GitHubCollector`)
  - Actions: **Read-only** (resolve `workflow_run` PR associations and verify producer artifacts)
- **Authentication secrets:** Store the App ID (`MERGE_VERDICT_APP_ID` repository variable or secret) and private key (`MERGE_VERDICT_APP_PRIVATE_KEY` secret) in repository Actions settings. Install the App on the target repositories.

### 2. Mint an Installation Token in `.github/workflows/merge-verdict.yml`

Mint a short-lived installation token scoped strictly to the current repository during the `evaluate` job using a full-SHA-pinned token action (`actions/create-github-app-token`, replacing `<full-40-char-sha>` before committing). Pass it to `approval-token` (once `#307` is merged) while keeping explicit `checks: write` on the job `GITHUB_TOKEN` (or passing the App token for `github-token` as well if you want the check run published under the App identity):

```yaml
permissions:
  contents: read
  pull-requests: read
  checks: write
  statuses: read
  issues: read
  actions: read

steps:
  - name: Generate Merge Verdict App token
    id: app-token
    uses: actions/create-github-app-token@<full-40-char-sha> # replace with a verified 40-char commit SHA
    with:
      app-id: ${{ secrets.MERGE_VERDICT_APP_ID || vars.MERGE_VERDICT_APP_ID }}
      private-key: ${{ secrets.MERGE_VERDICT_APP_PRIVATE_KEY }}
      repositories: ${{ github.event.repository.name }}

  - name: Run Merge Verdict
    uses: ./
    env:
      MERGE_VERDICT_LOCKED_HEAD_SHA: ${{ needs.resolve-head.outputs.sha }}
    with:
      github-token: ${{ secrets.GITHUB_TOKEN }}
      approval-token: ${{ steps.app-token.outputs.token }}
```

Run `just check-action-pins` after updating any workflow file so every external `uses:` pin stays verified at a 40-character commit SHA. Note that `github-token` (not `approval-token`) is used by `runAction` for GitHub Checks API publication unless you intentionally supply the App token for both inputs.

### 3. Security Warning: Avoid Plain `GITHUB_TOKEN` for Approvals

Do **not** rely on the default `GITHUB_TOKEN` (`github-actions[bot]`) to submit formal PR approvals:

- GitHub repositories with default Actions settings forbid `GITHUB_TOKEN` from approving pull requests (`Can GitHub Actions create and approve pull requests`), returning HTTP 422.
- Even when repository settings permit it, `github-actions[bot]` shares an identity with unrelated CI workflows, so Merge Verdict cannot distinguish its own managed approvals from other automation (`isOwnedReview` refuses dismissal when a dedicated installation token is absent).
- Using a separate `approval-token` from a dedicated `merge-verdict` App isolates review authority (`merge-verdict[bot]`) and keeps branch protection rules auditably separated.

### 4. Configure `.github/merge-verdict.yml` Risk Tiers and Providers

Configure `approval` in `.github/merge-verdict.yml` on your protected base branch (`strictest-matching-tier-wins`):

```yaml
approval:
  required_check: merge-verdict
  providers:
    - github_app
  require_verified_commit: true

  risk:
    low:
      paths:
        - "docs/**"
        - "**/*.md"
      automated_approval: allowed
      require_human_review: false
      effort: lite

    high:
      paths:
        - ".github/workflows/**"
        - "src/**"
        - "scripts/**"
      automated_approval: additional_review
      require_human_review: true
      effort: max
```

- Automated approval is eligible (`canAutoApprove: true` in `evaluateRiskTier` in `src/policy/risk-tier.ts`) only when the strictest matched tier (or fallback baseline) has `automated_approval: allowed` and `require_human_review: false`.
- In the current risk-tier evaluator (`src/policy/risk-tier.ts`), setting `automated_approval: disallowed`, `automated_approval: additional_review`, or `require_human_review: true` evaluates `canAutoApprove` to `false`, disabling automated `APPROVE` emission and triggering dismissal of any prior owned `merge-verdict[bot]` approval.

### 5. Provider Comparison and Branch Protection Recognition

| Provider         | Reviewer Identity                    | Requirement                                                            | Branch Protection / Ruleset Notes                                                                                                                                                                                                     |
| :--------------- | :----------------------------------- | :--------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `github_app`     | `merge-verdict[bot]`                 | Dedicated App installation token (`Pull requests: write`)              | Counts as 1 approving review only if repository rules allow GitHub App approvals toward required reviewer counts; CODEOWNERS still requires listed owners. Enable "Dismiss stale pull request approvals when new commits are pushed". |
| `github_copilot` | `copilot-pull-request-reviewer[bot]` | Existing Copilot `APPROVED` review or deployment-supplied request hook | Copilot reviews vary by repository plan/quota; counts toward approving reviews only if rulesets recognize that bot account and commit SHA.                                                                                            |
| `none`           | None (status check only)             | Built-in `GITHUB_TOKEN` (`Checks: write`)                              | Recommended default. Branch protection gates merges solely via the required `merge-verdict` status check, while humans supply required peer approvals.                                                                                |

Because GitHub branch protection and ruleset settings control whether bot approvals satisfy required-review counts (or CODEOWNERS), keep `merge-verdict` configured as a **required status check** regardless of which approval provider is active. See [ADR 0002](adr/0002-authoritative-status-check-vs-pr-approval.md) and [Verification Policy](verification-policy.md).
