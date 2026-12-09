import { randomBytes } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { Octokit } from "@octokit/rest";
import {
  type CollectPullRequestInput,
  createGitHubCollector,
  type GitHubPullRequestData,
} from "../collector/github-collector.js";
import { DEFAULT_CONFIG_FILE_PATH, parseConfig } from "../config/loader.js";
import { VERSION } from "../index.js";
import type { VerificationEffort } from "../models/config.js";
import type { ReviewSnapshot } from "../models/snapshot.js";
import {
  buildReviewSnapshotFromPullRequest,
  type ReviewerNormalizer,
} from "../normalizers/index.js";
import { evaluatePolicy, type PolicyEvaluation, type PolicyVerdict } from "../policy/evaluator.js";
import { checkIssueLinks } from "../policy/issue-links.js";
import { evaluateRiskTier, type RiskTierEvaluation } from "../policy/risk-tier.js";
import { parseMaintainerWaivers } from "../policy/waivers.js";
import type {
  ApprovalClient,
  ApprovalProviderName,
  ApprovalResult,
} from "../publisher/approval-provider.js";
import {
  type ChecksClient,
  createOctokitChecksClient,
  publishCheckRun,
  publishErrorCheckRun,
} from "../publisher/checks-api.js";
import { type ChecksReport, formatChecksReport } from "../publisher/checks-formatter.js";
import {
  createOctokitApprovalClient,
  DEFAULT_APPROVAL_AUTHOR,
  publishPullRequestApproval,
} from "../publisher/pr-review.js";

/**
 * Bot identities that Merge Verdict ignores to prevent self-triggering loops.
 */
export const SELF_BOT_ACTORS = [
  "merge-verdict[bot]",
  "github-actions[bot]",
  "dependabot[bot]",
] as const;

/**
 * Well-known plain-login bots without [bot] suffix that are excluded from interactive events.
 */
export const KNOWN_BOT_LOGINS = new Set([
  "dependabot",
  "renovate",
  "snyk-bot",
  "codecov-commenter",
  "greenkeeper",
]);

/**
 * Authoritative workflow names permitted to trigger verification via workflow_run completions.
 * Stored with exact casing matching `.github/workflows/merge-verdict.yml`.
 */
export const ALLOWED_WORKFLOW_RUN_NAMES = new Set([
  "ci",
  "coverage",
  "CodeQL",
  "DeepSeek Review",
  "PR-Agent",
]);

const SELF_WORKFLOW_RUN_NAMES = new Set(["merge-verdict", "runner / merge-verdict"]);

/**
 * Known automated reviewer bots permitted to trigger evaluation on pull_request_review events.
 * Stored in lower-case for case-insensitive normalization against review.user.login.
 * Actions-based automated reviewers (such as PR-Agent or DeepSeek Review) execute under github-actions[bot]
 * and evaluate upon workflow completion via workflow_run; they are excluded here to avoid interactive loops.
 */
export const ALLOWED_REVIEWER_BOTS = new Set([
  "coderabbitai",
  "coderabbitai[bot]",
  "sourcery-ai",
  "sourcery-ai[bot]",
  "copilot-pull-request-reviewer[bot]",
  "chatgpt-codex-connector",
  "chatgpt-codex-connector[bot]",
]);

/**
 * Terminal verdict values emitted by the GitHub Action entry point.
 */
export type ActionVerdict = PolicyVerdict | "SKIPPED_SELF_EVENT";

/**
 * Minimal collector interface used by the GitHub Action entry point.
 */
export interface PullRequestCollector {
  collectPullRequest(input: CollectPullRequestInput): Promise<GitHubPullRequestData>;
}

/**
 * Event context inspected by the self-triggering loop guard.
 */
export interface SelfTriggerContext {
  readonly eventName?: string | undefined;
  readonly actor?: string | undefined;
  readonly payload?: Record<string, unknown> | null | undefined;
  readonly requiredCheckName?: string | undefined;
  readonly allowedWorkflowNames?: ReadonlySet<string> | undefined;
  readonly currentWorkflowName?: string | undefined;
}

/**
 * Outcome of checking whether a workflow run was triggered by Merge Verdict itself.
 */
export interface SelfTriggerResult {
  readonly skipped: boolean;
  readonly reason: string | null;
}

/**
 * Validated owner and repository pair.
 */
export interface RepositoryCoordinates {
  readonly owner: string;
  readonly repo: string;
  readonly fullName: string;
}

/**
 * Runtime options for deterministic testing and dependency injection.
 */
export interface ActionRuntimeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly collector?: PullRequestCollector;
  readonly checksClient?: ChecksClient;
  readonly createChecksClient?: (token: string) => ChecksClient;
  readonly approvalClient?: ApprovalClient;
  readonly createApprovalClient?: (
    token: string,
    options: { readonly hasDedicatedToken: boolean },
  ) => ApprovalClient;
  readonly createCollector?: (token: string) => PullRequestCollector;
  readonly now?: () => Date;
  readonly normalizers?: readonly ReviewerNormalizer[];
  readonly codeEvidenceSatisfied?: boolean;
  readonly repositoryRules?: readonly { id: string; satisfied: boolean }[];
  readonly requireIssueLink?: boolean;
  readonly pullRequestBody?: string | null;
}

/**
 * Structured result returned by a single GitHub Action execution.
 */
export interface ActionRunResult {
  readonly verdict: ActionVerdict;
  readonly summary: string;
  readonly report: string;
  readonly exitCode: 0 | 1;
  readonly skipped: boolean;
  readonly skipReason: string | null;
  readonly repository: string | null;
  readonly pullRequestNumber: number | null;
  readonly headSha: string | null;
  readonly snapshot: ReviewSnapshot | null;
  readonly riskTier: RiskTierEvaluation | null;
  readonly evaluation: PolicyEvaluation | null;
  readonly checksReport: ChecksReport | null;
  readonly approvalResult: ApprovalResult | null;
}

export const MERGE_VERDICT_APPROVAL_BODY_PREFIX = "Merge Verdict approved commit ";

const APPROVAL_EFFORT_MAP: Readonly<Record<VerificationEffort, "Lite" | "Balanced" | "Max">> = {
  lite: "Lite",
  balanced: "Balanced",
  max: "Max",
};

/**
 * Builds the default Octokit ApprovalClient and attests review ownership via
 * both the dedicated App bot identity and Merge Verdict's approval body prefix.
 */
export function createDefaultOctokitApprovalClient(
  octokit: Octokit,
  hasDedicatedToken: boolean,
): ApprovalClient {
  const attestedReviewIds = new Set<number>();
  const recordAttestedReview = (raw: unknown): void => {
    const record = asRecord(raw);
    if (record === null || typeof record.id !== "number") {
      return;
    }
    const user = asRecord(record.user);
    if (
      user?.login === DEFAULT_APPROVAL_AUTHOR &&
      typeof record.body === "string" &&
      record.body.startsWith(MERGE_VERDICT_APPROVAL_BODY_PREFIX)
    ) {
      attestedReviewIds.add(record.id);
    }
  };

  if (hasDedicatedToken) {
    octokit.hook.after("request", (response) => {
      const data: unknown = response.data;
      if (Array.isArray(data)) {
        for (const item of data) {
          recordAttestedReview(item);
        }
      } else {
        recordAttestedReview(data);
      }
    });
  }

  return createOctokitApprovalClient(octokit, {
    // shortcut: uses dedicated token + bot author/body prefix attestation; upgrade to persisted review IDs when durable state lands
    isOwnedReview: hasDedicatedToken ? (review) => attestedReviewIds.has(review.id) : () => false,
  });
}

function createRuntimeApprovalClient(
  tokenForClient: string,
  hasDedicatedToken: boolean,
  options: ActionRuntimeOptions,
): ApprovalClient {
  return (
    options.approvalClient ??
    (options.createApprovalClient
      ? options.createApprovalClient(tokenForClient, { hasDedicatedToken })
      : createDefaultOctokitApprovalClient(
          new Octokit({ auth: tokenForClient }),
          hasDedicatedToken,
        ))
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function isSelfBotLogin(login: string | undefined | null): boolean {
  if (!login) {
    return false;
  }
  const normalized = login.trim().toLowerCase();
  return SELF_BOT_ACTORS.some((bot) => bot.toLowerCase() === normalized);
}

function isBotLogin(login: string): boolean {
  const normalized = login.trim().toLowerCase();
  return (
    isSelfBotLogin(normalized) || normalized.endsWith("[bot]") || KNOWN_BOT_LOGINS.has(normalized)
  );
}

/**
 * Reads one action input without trimming. Dispatch pull request numbers must keep their raw spelling.
 */
function readActionInput(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const hyphenKey = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  const underscoreKey = `INPUT_${name.replace(/[- ]/g, "_").toUpperCase()}`;
  return env[hyphenKey] ?? env[underscoreKey];
}

/**
 * Reads a GitHub Actions input from environment variables without external dependencies.
 * Supports both hyphenated (`INPUT_GITHUB-TOKEN`) and underscored (`INPUT_GITHUB_TOKEN`) forms.
 */
export function getActionInput(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return readActionInput(name, env)?.trim() ?? "";
}

/**
 * Parses a boolean GitHub Action input string.
 */
export function parseBooleanInput(raw: string | undefined, defaultValue = false): boolean {
  if (raw === undefined || raw.trim() === "") {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  throw new TypeError(`Invalid boolean input value: "${raw}". Expected "true" or "false".`);
}

/**
 * Parses an optional comma- or newline-separated workflow allowlist input,
 * falling back to `ALLOWED_WORKFLOW_RUN_NAMES` when unset or blank.
 */
export function parseAllowedWorkflowNames(raw: string | undefined): ReadonlySet<string> {
  if (raw === undefined || raw.trim() === "") {
    return ALLOWED_WORKFLOW_RUN_NAMES;
  }
  const entries = raw
    .split(/[\r\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return new Set(entries);
}

/**
 * Writes a single-line or multiline output parameter to the `GITHUB_OUTPUT` file.
 */
export function writeActionOutput(
  name: string,
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const outputPath = env.GITHUB_OUTPUT?.trim();
  if (!outputPath) {
    return;
  }
  const delimiter = `ghadelimiter_${randomBytes(16).toString("hex")}`;
  appendFileSync(outputPath, `${name}<<${delimiter}\n${value}\n${delimiter}\n`, "utf8");
}

/**
 * Appends Markdown content to the `GITHUB_STEP_SUMMARY` file.
 */
export function appendStepSummary(markdown: string, env: NodeJS.ProcessEnv = process.env): void {
  const summaryPath = env.GITHUB_STEP_SUMMARY?.trim();
  if (!summaryPath) {
    return;
  }
  const normalized = markdown.endsWith("\n") ? markdown : `${markdown}\n`;
  appendFileSync(summaryPath, normalized, "utf8");
}

/**
 * Reads and parses the JSON webhook event payload from `GITHUB_EVENT_PATH`.
 */
export function loadEventPayload(eventPath: string | undefined): Record<string, unknown> | null {
  const trimmedPath = eventPath?.trim();
  if (!trimmedPath) {
    return null;
  }
  const raw = readFileSync(trimmedPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  const record = asRecord(parsed);
  if (record === null) {
    throw new TypeError("GitHub event payload root must be a JSON object.");
  }
  return record;
}

function getNestedString(
  parent: Record<string, unknown> | null | undefined,
  childKey: string,
  leafKey: string,
): string {
  const child = asRecord(parent?.[childKey]);
  const value = child?.[leafKey];
  return typeof value === "string" ? value.trim() : "";
}

function skipForkReviewEvent(
  eventName: string,
  payload: Record<string, unknown> | null,
): SelfTriggerResult | null {
  const pullRequestRecord = asRecord(payload?.pull_request);
  const headRecord = asRecord(pullRequestRecord?.head);
  const headRepoFullName = getNestedString(headRecord, "repo", "full_name");
  const repoFullName = getNestedString(payload, "repository", "full_name");
  if (
    pullRequestRecord === null ||
    headRecord === null ||
    headRepoFullName.length === 0 ||
    repoFullName.length === 0 ||
    headRepoFullName.toLowerCase() !== repoFullName.toLowerCase()
  ) {
    return {
      skipped: true,
      reason: `Ignored ${eventName} event for fork or unattributed pull request "${headRepoFullName || "deleted-fork"}". Refresh fork pull requests via pull_request_target, collaborator issue_comment, or workflow_dispatch.`,
    };
  }
  return null;
}

function isSelfWorkflowName(
  workflowName: string,
  currentWorkflowName?: string | undefined,
): boolean {
  const normalized = workflowName.trim().toLowerCase();
  if (SELF_WORKFLOW_RUN_NAMES.has(normalized)) {
    return true;
  }
  const normalizedCurrent = currentWorkflowName?.trim().toLowerCase() ?? "";
  return normalizedCurrent.length > 0 && normalized === normalizedCurrent;
}

/**
 * Evaluates mandatory loop-prevention guards from `docs/events-and-state.md` Section 2.2.
 */
export function isSelfTriggeredEvent(context: SelfTriggerContext): SelfTriggerResult {
  const eventName = context.eventName?.trim() ?? "";
  const actor = context.actor?.trim() ?? "";
  const payload = context.payload ?? null;
  const requiredCheckName = (context.requiredCheckName?.trim() || "merge-verdict").toLowerCase();

  if (eventName === "check_run") {
    const checkRun = asRecord(payload?.check_run);
    const checkName = typeof checkRun?.name === "string" ? checkRun.name.trim() : "";
    const normalizedCheckName = checkName.toLowerCase();
    // Normalize app slug to lowercase to mirror the workflow if gate check.
    const rawAppSlug = getNestedString(checkRun, "app", "slug");
    const appSlug = typeof rawAppSlug === "string" ? rawAppSlug.toLowerCase() : "";
    const isExactSelfCheck =
      normalizedCheckName === "merge-verdict" ||
      normalizedCheckName === "runner / merge-verdict" ||
      normalizedCheckName === requiredCheckName;
    if (isExactSelfCheck) {
      return {
        skipped: true,
        reason: `Ignored check_run event for self check "${checkName}".`,
      };
    }
    if (appSlug === "github-actions") {
      // shortcut: ignores github-actions check runs to avoid duplicate evaluations, relying on workflow_run for Actions completions
      return {
        skipped: true,
        reason: `Ignored check_run event for "${checkName}" from github-actions. Actions workflows refresh via workflow_run.`,
      };
    }
    if (appSlug === "merge-verdict") {
      return {
        skipped: true,
        reason: `Ignored check_run event for "${checkName}" from merge-verdict app.`,
      };
    }
    // Reject unattributed bot-triggered check_run events while allowing verified third-party Apps whose bot login differs from app.slug.
    const senderRecord = asRecord(payload?.sender);
    const senderLogin =
      typeof senderRecord?.login === "string" ? senderRecord.login.trim().toLowerCase() : "";
    const senderType =
      typeof senderRecord?.type === "string" ? senderRecord.type.trim().toLowerCase() : "";
    if (senderType === "bot" && appSlug.length === 0) {
      return {
        skipped: true,
        reason: `Ignored check_run event from bot sender "${senderLogin || actor}" without an attributed app slug.`,
      };
    }
  }

  if (eventName === "workflow_run") {
    const workflowRun = asRecord(payload?.workflow_run);
    const workflowName = typeof workflowRun?.name === "string" ? workflowRun.name.trim() : "";
    if (isSelfWorkflowName(workflowName, context.currentWorkflowName)) {
      return {
        skipped: true,
        reason: `Ignored workflow_run event for self workflow "${workflowName}".`,
      };
    }
    const headRepoFullName = getNestedString(workflowRun, "head_repository", "full_name");
    const repoFullName = getNestedString(payload, "repository", "full_name");
    if (
      headRepoFullName.length === 0 ||
      repoFullName.length === 0 ||
      headRepoFullName.toLowerCase() !== repoFullName.toLowerCase()
    ) {
      return {
        skipped: true,
        reason: `Ignored workflow_run event from untrusted or fork repository "${headRepoFullName}". Producer workflows must originate from "${repoFullName}".`,
      };
    }
    const allowedWorkflowNames = context.allowedWorkflowNames ?? ALLOWED_WORKFLOW_RUN_NAMES;
    if (!allowedWorkflowNames.has(workflowName)) {
      return {
        skipped: true,
        reason: `Ignored workflow_run event for "${workflowName}". Actions workflows must be allowlisted.`,
      };
    }
    // Allowlisted Actions workflows trigger Checks API re-collection.
    // Child check runs must be independently observed via the GitHub Checks API before emitting PASS.
    // Synthetic check runs are never fabricated, and parent workflow errors are not injected into policy inputs.
  }

  if (eventName === "pull_request_review") {
    const forkSkip = skipForkReviewEvent(eventName, payload);
    if (forkSkip !== null) {
      return forkSkip;
    }
    const action = typeof payload?.action === "string" ? payload.action.trim().toLowerCase() : "";
    const reviewRecord = asRecord(payload?.review);
    const reviewUser = asRecord(reviewRecord?.user);
    const reviewUserType =
      typeof reviewUser?.type === "string" ? reviewUser.type.trim().toLowerCase() : "";
    const reviewLogin = getNestedString(reviewRecord, "user", "login");
    // Invariant: Self-bots (merge-verdict, github-actions, dependabot) are unconditionally excluded.
    if (isSelfBotLogin(reviewLogin)) {
      return {
        skipped: true,
        reason: `Ignored pull_request_review event authored by "${reviewLogin}".`,
      };
    }
    // Only registered automated reviewers are permitted to trigger verification so unlisted bots cannot cause re-evaluations.
    const isBot = isBotLogin(reviewLogin) || reviewUserType === "bot";
    if (isBot && !ALLOWED_REVIEWER_BOTS.has(reviewLogin.toLowerCase())) {
      return {
        skipped: true,
        reason: `Ignored pull_request_review event authored by unlisted bot "${reviewLogin}".`,
      };
    }
    const senderRecord = asRecord(payload?.sender);
    const senderLogin = typeof senderRecord?.login === "string" ? senderRecord.login.trim() : "";
    const senderType =
      typeof senderRecord?.type === "string" ? senderRecord.type.trim().toLowerCase() : "";
    const actorIsBot = isBotLogin(actor);
    const senderIsBot = senderType === "bot" || isBotLogin(senderLogin);
    // GitHub enforces repository write permission on review dismissals; require a verified human sender for all dismissals.
    const isHumanDismissal =
      action === "dismissed" &&
      !actorIsBot &&
      !senderIsBot &&
      actor.length > 0 &&
      senderLogin.length > 0 &&
      senderType === "user";
    if (action === "dismissed") {
      if (!isHumanDismissal) {
        return {
          skipped: true,
          reason: `Ignored pull_request_review dismissal without verified human sender "${senderLogin || actor}".`,
        };
      }
    } else {
      if (
        isBot &&
        actor.length > 0 &&
        actor.toLowerCase() !== reviewLogin.toLowerCase() &&
        !ALLOWED_REVIEWER_BOTS.has(actor.toLowerCase())
      ) {
        return {
          skipped: true,
          reason: `Ignored pull_request_review event where actor "${actor}" does not match reviewer bot "${reviewLogin}".`,
        };
      }
      const actorIsUnlistedBot = actorIsBot && !ALLOWED_REVIEWER_BOTS.has(actor.toLowerCase());
      const senderIsUnlistedBot =
        senderIsBot && !ALLOWED_REVIEWER_BOTS.has(senderLogin.toLowerCase());
      if (actorIsUnlistedBot || senderIsUnlistedBot) {
        const offendingLogin = actorIsUnlistedBot ? actor : senderLogin || actor;
        return {
          skipped: true,
          reason: `Ignored pull_request_review event triggered by unlisted bot actor "${offendingLogin}".`,
        };
      }
      if (!isBot) {
        const reviewAssociation =
          typeof reviewRecord?.author_association === "string"
            ? reviewRecord.author_association.trim().toUpperCase()
            : "";
        const isCollaboratorAssociation =
          reviewAssociation === "OWNER" ||
          reviewAssociation === "MEMBER" ||
          reviewAssociation === "COLLABORATOR";
        const isSameAuthor =
          senderLogin.length > 0 && reviewLogin.toLowerCase() === senderLogin.toLowerCase();
        if (
          actor.length === 0 ||
          !senderRecord ||
          senderType !== "user" ||
          !isSameAuthor ||
          !isCollaboratorAssociation
        ) {
          return {
            skipped: true,
            reason: `Ignored pull_request_review event from non-collaborator "${reviewLogin || actor}".`,
          };
        }
      }
    }
  }

  if (eventName === "issue_comment" || eventName === "pull_request_review_comment") {
    // Fork PR issue_comment refreshes are intentional: GitHubCollector reads fork head.sha via API while loading policy from base.sha.
    if (eventName === "pull_request_review_comment") {
      const forkSkip = skipForkReviewEvent(eventName, payload);
      if (forkSkip !== null) {
        return forkSkip;
      }
    }
    const commentRecord = asRecord(payload?.comment);
    const commentUser = asRecord(commentRecord?.user);
    const commentUserType =
      typeof commentUser?.type === "string" ? commentUser.type.trim().toLowerCase() : "";
    const commentLogin = getNestedString(commentRecord, "user", "login");
    const senderRecord = asRecord(payload?.sender);
    const senderLogin = typeof senderRecord?.login === "string" ? senderRecord.login.trim() : "";
    const senderType =
      typeof senderRecord?.type === "string" ? senderRecord.type.trim().toLowerCase() : "";
    const commentAssociation =
      typeof commentRecord?.author_association === "string"
        ? commentRecord.author_association.trim().toUpperCase()
        : "";
    // Reject all bot-authored comments to avoid interactive amplification and evidence mutation surfaces.
    if (isBotLogin(commentLogin) || commentUserType === "bot") {
      return {
        skipped: true,
        reason: `Ignored ${eventName} event authored by "${commentLogin}".`,
      };
    }
    if (
      isBotLogin(actor) ||
      isBotLogin(senderLogin) ||
      (senderType.length > 0 && senderType !== "user")
    ) {
      return {
        skipped: true,
        reason: `Ignored ${eventName} event triggered by bot actor "${actor || senderLogin}".`,
      };
    }
    // GitHub webhook payloads provide server-computed author_association on comments rather than sender objects,
    // so require same-author sender identity alongside collaborator association on the comment.
    const isSameAuthor =
      senderLogin.length > 0 && commentLogin.toLowerCase() === senderLogin.toLowerCase();
    const isCollaborator =
      (commentAssociation === "OWNER" ||
        commentAssociation === "MEMBER" ||
        commentAssociation === "COLLABORATOR") &&
      senderType === "user" &&
      isSameAuthor;
    if (actor.length === 0 || !senderRecord || !isCollaborator) {
      return {
        skipped: true,
        reason: `Ignored ${eventName} event from non-collaborator "${senderLogin}".`,
      };
    }
  }

  const isCompletionEvent = eventName === "workflow_run" || eventName === "check_run";
  if (!isCompletionEvent && isSelfBotLogin(actor)) {
    return {
      skipped: true,
      reason: `Ignored event triggered by bot actor "${actor}".`,
    };
  }

  if (!isCompletionEvent && eventName !== "workflow_dispatch") {
    const senderLogin = getNestedString(payload, "sender", "login");
    if (isSelfBotLogin(senderLogin)) {
      return {
        skipped: true,
        reason: `Ignored event triggered by bot sender "${senderLogin}".`,
      };
    }
  }

  return { skipped: false, reason: null };
}

/**
 * Validates and extracts `owner/repo` coordinates from `GITHUB_REPOSITORY` or event payload.
 */
export function parseRepository(
  rawRepository: string | undefined,
  payload?: Record<string, unknown> | null,
): RepositoryCoordinates | null {
  const fallbackFullName = getNestedString(payload, "repository", "full_name");
  const candidate = rawRepository?.trim() || fallbackFullName;
  if (!candidate) {
    return null;
  }

  const parts = candidate.split("/");
  if (parts.length !== 2) {
    return null;
  }
  const [owner, repo] = parts;
  const segmentPattern = /^[A-Za-z0-9_.-]+$/;
  if (
    !owner ||
    !repo ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    !segmentPattern.test(owner) ||
    !segmentPattern.test(repo)
  ) {
    return null;
  }

  return {
    owner,
    repo,
    fullName: `${owner}/${repo}`,
  };
}

function parsePositiveSafeInteger(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string") {
    // The concurrency group is fixed to the raw spelling before this action runs.
    // Trimming would publish pull request 42 from a different group than an automatic event.
    if (!/^[1-9][0-9]*$/.test(value)) {
      return null;
    }
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/**
 * Returns a positive safe integer pull request number from the action input or webhook payload.
 * String values must be the canonical decimal form with no surrounding whitespace.
 * Numeric payload fields are accepted when they are positive safe integers.
 */
export function extractPullRequestNumber(
  inputPullRequestNumber: string | undefined,
  payload?: Record<string, unknown> | null,
  allowedWorkflowNames: ReadonlySet<string> = ALLOWED_WORKFLOW_RUN_NAMES,
  currentWorkflowName?: string,
): number | null {
  // Whitespace-only input is absent. Any other spelling is validated as written.
  if (inputPullRequestNumber !== undefined && inputPullRequestNumber.trim() !== "") {
    return parsePositiveSafeInteger(inputPullRequestNumber);
  }

  if (!payload) {
    return null;
  }

  for (const containerKey of ["inputs", "client_payload"] as const) {
    const container = asRecord(payload[containerKey]);
    for (const key of ["pull_request_number", "pr_number"] as const) {
      const rawVal = container?.[key];
      if (rawVal !== undefined && rawVal !== null && rawVal !== "") {
        return parsePositiveSafeInteger(rawVal);
      }
    }
  }

  const pullRequest = asRecord(payload.pull_request);
  if (pullRequest?.number !== undefined && pullRequest.number !== null) {
    return parsePositiveSafeInteger(pullRequest.number);
  }

  const issue = asRecord(payload.issue);
  if (issue && asRecord(issue.pull_request) !== null && issue.number !== undefined) {
    return parsePositiveSafeInteger(issue.number);
  }

  // Defensive guard: reject synthesized payloads where both run blocks are present with conflicting PR associations.
  const checkRun = asRecord(payload.check_run);
  const workflowRun = asRecord(payload.workflow_run);
  const checkRunPrs = Array.isArray(checkRun?.pull_requests) ? checkRun.pull_requests : null;
  const workflowRunPrs = Array.isArray(workflowRun?.pull_requests)
    ? workflowRun.pull_requests
    : null;
  if ((checkRunPrs && checkRunPrs.length > 1) || (workflowRunPrs && workflowRunPrs.length > 1)) {
    return null;
  }
  if (checkRunPrs && workflowRunPrs && checkRunPrs.length === 1 && workflowRunPrs.length === 1) {
    const checkPrNum = parsePositiveSafeInteger(asRecord(checkRunPrs[0])?.number);
    const wfPrNum = parsePositiveSafeInteger(asRecord(workflowRunPrs[0])?.number);
    if (checkPrNum === null || wfPrNum === null || checkPrNum !== wfPrNum) {
      return null;
    }
  }

  // Evaluates check_run before workflow_run because check_run payloads carry direct check associations.
  for (const runKey of ["check_run", "workflow_run"] as const) {
    const runRecord = asRecord(payload[runKey]);
    if (runKey === "check_run") {
      const checkName =
        typeof runRecord?.name === "string" ? runRecord.name.trim().toLowerCase() : "";
      const appSlug = getNestedString(runRecord, "app", "slug").toLowerCase();
      const senderType = getNestedString(payload, "sender", "type").toLowerCase();
      if (
        checkName === "merge-verdict" ||
        checkName === "runner / merge-verdict" ||
        appSlug === "github-actions" ||
        appSlug === "merge-verdict" ||
        (senderType === "bot" && appSlug.length === 0)
      ) {
        continue;
      }
    }
    if (runKey === "workflow_run") {
      const workflowName = typeof runRecord?.name === "string" ? runRecord.name.trim() : "";
      if (
        isSelfWorkflowName(workflowName, currentWorkflowName) ||
        !allowedWorkflowNames.has(workflowName)
      ) {
        continue;
      }
      const headRepo = getNestedString(runRecord, "head_repository", "full_name");
      const baseRepo = getNestedString(payload, "repository", "full_name");
      if (
        headRepo.length === 0 ||
        baseRepo.length === 0 ||
        headRepo.toLowerCase() !== baseRepo.toLowerCase()
      ) {
        continue;
      }
    }
    if (Array.isArray(runRecord?.pull_requests) && runRecord.pull_requests.length === 1) {
      const firstPr = asRecord(runRecord.pull_requests[0]);
      if (firstPr?.number !== undefined && firstPr.number !== null) {
        return parsePositiveSafeInteger(firstPr.number);
      }
    }
  }

  return null;
}

function sanitizeDiagnostic(message: string): string {
  const redacted = message.replace(
    /\b(gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g,
    "[REDACTED_TOKEN]",
  );
  return redacted.length > 2000 ? `${redacted.slice(0, 1997)}...` : redacted;
}

function failBeforeSnapshot(params: {
  readonly env: NodeJS.ProcessEnv;
  readonly repository: string | null;
  readonly pullRequestNumber: number | null;
  readonly configPath: string;
  readonly evaluatedAt: string;
  readonly summary: string;
  readonly diagnostic: string;
  readonly noCheckCreatedNotice?: boolean;
}): ActionRunResult {
  const lines: string[] = [
    "# Merge Verdict: ERROR",
    "",
    `Version: ${VERSION}`,
    "",
    `Repository: ${params.repository ?? "unavailable"}`,
    "",
    `Pull request: ${params.pullRequestNumber !== null ? `#${params.pullRequestNumber}` : "unavailable"}`,
    "",
    `Config path: ${params.configPath}`,
    "",
    `Evaluated at: ${params.evaluatedAt}`,
    "",
  ];

  if (params.noCheckCreatedNotice) {
    lines.push(
      "No GitHub check run was created because the target repository or pull request number could not be resolved.",
      "",
    );
  }

  lines.push(
    "## Failure Summary",
    "",
    params.summary,
    "",
    "## Diagnostic Details",
    "",
    params.diagnostic,
    "",
  );
  const report = lines.join("\n");

  writeActionOutput("verdict", "ERROR", params.env);
  writeActionOutput("summary", params.summary, params.env);
  writeActionOutput("approval-status", "not_run", params.env);
  appendStepSummary(report, params.env);
  process.exitCode = 1;

  return {
    verdict: "ERROR",
    summary: params.summary,
    report,
    exitCode: 1,
    skipped: false,
    skipReason: null,
    repository: params.repository,
    pullRequestNumber: params.pullRequestNumber,
    headSha: null,
    snapshot: null,
    riskTier: null,
    evaluation: null,
    checksReport: null,
    approvalResult: null,
  };
}

function appendMetadataFooter(params: {
  readonly baseText: string;
  readonly configPath: string;
  readonly policyVersion: string;
  readonly headSha: string;
  readonly risk: RiskTierEvaluation;
  readonly evaluation: PolicyEvaluation;
  readonly approvalResult?: ApprovalResult;
  readonly approvalDiagnostic?: string;
}): string {
  const lines: string[] = [
    params.baseText.trimEnd(),
    "",
    "## Verification Metadata",
    "",
    `- Engine version: \`${VERSION}\``,
    `- Evaluated head SHA: \`${params.headSha}\``,
    `- Base policy revision: \`${params.policyVersion}\``,
    `- Policy path: \`${params.configPath}\``,
    `- Path risk tier: \`${params.risk.tier ?? "baseline"}\` (effort: \`${params.risk.effort}\`, automated approval: \`${params.risk.automatedApproval}\`, human review required: \`${String(params.risk.requiresHumanReview)}\`, auto-approve eligible: \`${String(params.risk.canAutoApprove)}\`)`,
  ];
  if (params.approvalResult) {
    const diagnosticSuffix = params.approvalDiagnostic ? ` (${params.approvalDiagnostic})` : "";
    lines.push(
      `- Approval status: \`${params.approvalResult.approvalStatus}\` (provider: \`${params.approvalResult.provider}\`, branch protection recognition: \`${params.approvalResult.countsTowardBranchProtection}\`)${diagnosticSuffix}`,
    );
  }
  lines.push("", "## Policy Conditions", "");

  if (params.evaluation.reasons.length === 0) {
    lines.push("All 8 policy conditions were satisfied.", "");
  } else {
    lines.push(
      "| Condition | Outcome | Code | Subject |",
      "| --- | --- | --- | --- |",
      ...params.evaluation.reasons.map(
        (reason) =>
          `| ${reason.condition} | ${reason.outcome} | \`${reason.code}\` | \`${reason.subject}\` |`,
      ),
      "",
    );
  }

  return lines.join("\n");
}

function haveSameStringSet(left: readonly string[], right: readonly string[]): boolean {
  const sortedLeft = [...new Set(left)].sort();
  const sortedRight = [...new Set(right)].sort();
  if (sortedLeft.length !== sortedRight.length) {
    return false;
  }
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}

function formatError(error: unknown): string {
  return sanitizeDiagnostic(error instanceof Error ? error.message : String(error));
}

function isOwnedCheckArtifact(
  checkRun: GitHubPullRequestData["checkRuns"][number],
  requiredCheckName: string,
): boolean {
  const normalizedName = checkRun.name.trim().toLowerCase();
  const normalizedRequired = requiredCheckName.trim().toLowerCase() || "merge-verdict";
  const normalizedAppSlug = (checkRun.appSlug ?? "").trim().toLowerCase();
  if (normalizedName === "runner / merge-verdict") {
    return normalizedAppSlug === "github-actions";
  }
  if (normalizedName === "merge-verdict" || normalizedName === normalizedRequired) {
    return normalizedAppSlug === "github-actions" || normalizedAppSlug === "merge-verdict";
  }
  return false;
}

function buildSnapshot(
  prData: GitHubPullRequestData,
  capturedAt: string,
  requiredCheckName: string,
  normalizers?: readonly ReviewerNormalizer[],
): ReviewSnapshot {
  const filteredPrData: GitHubPullRequestData = {
    ...prData,
    checkRuns: prData.checkRuns.filter(
      (checkRun) => !isOwnedCheckArtifact(checkRun, requiredCheckName),
    ),
  };
  return buildReviewSnapshotFromPullRequest(filteredPrData, {
    capturedAt,
    ...(normalizers ? { normalizers } : {}),
    ...(filteredPrData.ancestorCommitShas !== undefined
      ? { ancestorCommitShas: filteredPrData.ancestorCommitShas }
      : {}),
  });
}

function hasCollectionDrift(
  initial: GitHubPullRequestData,
  next: GitHubPullRequestData,
  trackBody: boolean,
): boolean {
  return (
    next.baseSha !== initial.baseSha ||
    next.policyVersion !== initial.policyVersion ||
    next.policyContent !== initial.policyContent ||
    !haveSameStringSet(next.changedFilePaths, initial.changedFilePaths) ||
    (trackBody && (next.body ?? null) !== (initial.body ?? null)) ||
    JSON.stringify(parseMaintainerWaivers(initial.conversationComments, initial.headSha)) !==
      JSON.stringify(parseMaintainerWaivers(next.conversationComments, next.headSha))
  );
}

/**
 * Executes the Merge Verdict GitHub Action workflow entry point.
 */
export async function runAction(options: ActionRuntimeOptions = {}): Promise<ActionRunResult> {
  const env = options.env ?? process.env;
  const evaluatedAt = (options.now?.() ?? new Date()).toISOString();
  const configPath = getActionInput("config-path", env) || DEFAULT_CONFIG_FILE_PATH;

  let payload: Record<string, unknown> | null = null;
  try {
    payload = loadEventPayload(env.GITHUB_EVENT_PATH);
  } catch (error) {
    const diagnostic = formatError(error);
    return failBeforeSnapshot({
      env,
      repository: env.GITHUB_REPOSITORY?.trim() || null,
      pullRequestNumber: null,
      configPath,
      evaluatedAt,
      summary: `ERROR: Failed to read GitHub event payload (${diagnostic}).`,
      diagnostic,
      noCheckCreatedNotice: true,
    });
  }

  const allowedWorkflowNames = parseAllowedWorkflowNames(getActionInput("allowed-workflows", env));
  const currentWorkflowName = env.GITHUB_WORKFLOW?.trim() || undefined;

  // Invariant: Unindexed or missing check runs are never synthesized with placeholder records.
  // Downstream policy evaluation verifies observed Checks API state directly.
  const selfTrigger = isSelfTriggeredEvent({
    eventName: env.GITHUB_EVENT_NAME,
    actor: env.GITHUB_ACTOR,
    payload,
    allowedWorkflowNames,
    currentWorkflowName,
  });

  if (selfTrigger.skipped) {
    const summary = `SKIPPED_SELF_EVENT: ${selfTrigger.reason}`;
    const report = [
      "# Merge Verdict: SKIPPED_SELF_EVENT",
      "",
      `Version: ${VERSION}`,
      "",
      summary,
      "",
    ].join("\n");
    writeActionOutput("verdict", "SKIPPED_SELF_EVENT", env);
    writeActionOutput("summary", summary, env);
    writeActionOutput("approval-status", "not_run", env);
    appendStepSummary(report, env);
    return {
      verdict: "SKIPPED_SELF_EVENT",
      summary,
      report,
      exitCode: 0,
      skipped: true,
      skipReason: selfTrigger.reason,
      repository: null,
      pullRequestNumber: null,
      headSha: null,
      snapshot: null,
      riskTier: null,
      evaluation: null,
      checksReport: null,
      approvalResult: null,
    };
  }

  const repository = parseRepository(env.GITHUB_REPOSITORY, payload);
  const pullRequestNumberInput = readActionInput("pull-request-number", env);
  const pullRequestNumber = extractPullRequestNumber(
    pullRequestNumberInput,
    payload,
    allowedWorkflowNames,
    currentWorkflowName,
  );

  if (repository === null || pullRequestNumber === null) {
    const missingParts: string[] = [];
    if (repository === null) {
      missingParts.push("repository (expected owner/repo)");
    }
    if (pullRequestNumber === null) {
      missingParts.push("pull request number (expected positive integer)");
    }
    const diagnostic = `Missing or invalid ${missingParts.join(" and ")} for event "${env.GITHUB_EVENT_NAME ?? "unknown"}".`;
    return failBeforeSnapshot({
      env,
      repository: repository?.fullName ?? null,
      pullRequestNumber,
      configPath,
      evaluatedAt,
      summary: `ERROR: ${diagnostic} No check run was created.`,
      diagnostic,
      noCheckCreatedNotice: true,
    });
  }

  const token = getActionInput("github-token", env) || env.GITHUB_TOKEN?.trim() || "";
  // Only the runner-provided repository identifies the authenticated publication target.
  const trustedRepository = parseRepository(env.GITHUB_REPOSITORY);
  let checksClient: ChecksClient | undefined;
  let trustedHeadSha: string | null = null;
  let checkName: string | undefined;
  let failFast = false;
  let initialPrData: GitHubPullRequestData;
  let config: ReturnType<typeof parseConfig>;
  let snapshot: ReviewSnapshot;
  let collector: PullRequestCollector;
  const collectInput: CollectPullRequestInput = {
    owner: repository.owner,
    repo: repository.repo,
    pullRequestNumber,
    configPath,
  };

  try {
    if (trustedRepository === null) {
      throw new Error("No trusted runner repository is available for check publication.");
    }
    checksClient =
      options.checksClient ??
      (
        options.createChecksClient ??
        ((auth: string) => createOctokitChecksClient(new Octokit({ auth })))
      )(token);
    trustedHeadSha = await checksClient.getHeadSha({
      owner: trustedRepository.owner,
      repo: trustedRepository.repo,
      pullNumber: pullRequestNumber,
    });
    if (!/^[a-fA-F0-9]{40}$/.test(trustedHeadSha)) {
      trustedHeadSha = null;
      throw new Error("Authenticated pull request response did not contain a valid head SHA.");
    }
    const lockedHeadSha = env.MERGE_VERDICT_LOCKED_HEAD_SHA;
    if (lockedHeadSha !== undefined && lockedHeadSha !== trustedHeadSha) {
      trustedHeadSha = null;
      throw new Error("Pull request head changed while waiting for the publication lock.");
    }
    failFast = parseBooleanInput(getActionInput("fail-fast", env), false);
    collector = options.collector ?? (options.createCollector ?? createGitHubCollector)(token);
    initialPrData = await collector.collectPullRequest(collectInput);
    if (lockedHeadSha !== undefined && initialPrData.headSha !== lockedHeadSha) {
      trustedHeadSha = null;
      throw new Error("Collected pull request head does not match the publication lock.");
    }
    config = parseConfig(initialPrData.policyContent);
    checkName = config.approval.requiredCheck;
    snapshot = buildSnapshot(
      initialPrData,
      evaluatedAt,
      config.approval.requiredCheck,
      options.normalizers,
    );
  } catch (error) {
    let diagnostic = formatError(error);
    if (checksClient !== undefined && trustedRepository !== null && trustedHeadSha !== null) {
      try {
        await publishErrorCheckRun(checksClient, {
          owner: trustedRepository.owner,
          repo: trustedRepository.repo,
          pullNumber: pullRequestNumber,
          headSha: trustedHeadSha,
          evaluatedAt,
          errorCode: "PRE_EVALUATION_ERROR",
          errorMessage: diagnostic,
          ...(checkName === undefined ? {} : { checkName }),
        });
      } catch (publicationError) {
        diagnostic = sanitizeDiagnostic(
          `${diagnostic}; Check publication failed: ${formatError(publicationError)}`,
        );
      }
    }
    return failBeforeSnapshot({
      env,
      repository: repository.fullName,
      pullRequestNumber,
      configPath,
      evaluatedAt,
      summary: `ERROR: Pre-evaluation failure for ${repository.fullName}#${pullRequestNumber} (${diagnostic}).`,
      diagnostic,
    });
  }

  const risk = evaluateRiskTier(initialPrData.changedFilePaths, config);
  const unresolvedThreadIds = initialPrData.reviewThreads
    .filter((thread) => !thread.isResolved)
    .map((thread) => thread.id);

  const requireIssueLink =
    options.requireIssueLink ?? config.verification.requireIssueLinks === true;
  const trackBodyFreshness = requireIssueLink && options.pullRequestBody === undefined;

  const executionErrors: string[] = [];
  let finalSnapshot = {
    headSha: snapshot.headSha,
    stateFingerprint: snapshot.stateFingerprint,
  };

  try {
    const finalPrData = await collector.collectPullRequest(collectInput);
    const finalReviewSnapshot = buildSnapshot(
      finalPrData,
      evaluatedAt,
      config.approval.requiredCheck,
      options.normalizers,
    );
    const collectionDrifted = hasCollectionDrift(initialPrData, finalPrData, trackBodyFreshness);
    finalSnapshot = {
      headSha: finalReviewSnapshot.headSha,
      stateFingerprint: collectionDrifted
        ? `stale-policy-or-paths:${snapshot.stateFingerprint}`
        : finalReviewSnapshot.stateFingerprint,
    };
  } catch (error) {
    executionErrors.push(formatError(error));
  }

  const repositoryRules = [...(options.repositoryRules ?? [])];
  const pullRequestBody =
    options.pullRequestBody !== undefined ? options.pullRequestBody : (initialPrData.body ?? null);
  if (requireIssueLink) {
    const issueCheck = checkIssueLinks(pullRequestBody);
    repositoryRules.push({
      id: "issue-links",
      satisfied: issueCheck.failureMessage === null,
    });
  }

  const codeEvidenceSatisfied = options.codeEvidenceSatisfied;

  const waivers = parseMaintainerWaivers(initialPrData.conversationComments, snapshot.headSha);

  let evaluation = evaluatePolicy({
    snapshot,
    config,
    finalSnapshot,
    executionErrors,
    repositoryRules,
    unresolvedThreadIds,
    waivers,
    ...(config.blockingSeverityThreshold !== undefined
      ? { blockingSeverityThreshold: config.blockingSeverityThreshold }
      : {}),
    ...(config.permittedCheckConclusions !== undefined
      ? { permittedCheckConclusions: config.permittedCheckConclusions }
      : {}),
    ...(codeEvidenceSatisfied !== undefined ? { codeEvidenceSatisfied } : {}),
  });

  const dedicatedApprovalToken = getActionInput("approval-token", env);
  const hasDedicatedToken = dedicatedApprovalToken.length > 0;
  const hasExplicitApprovalClient =
    options.approvalClient !== undefined || options.createApprovalClient !== undefined;
  const approvalToken = dedicatedApprovalToken || token;
  const activeProviders = config.approval.providers.filter(
    (provider): provider is Exclude<ApprovalProviderName, "none"> => provider !== "none",
  );

  let checkRunUrl = "";
  try {
    const publication = await publishCheckRun(checksClient, {
      owner: repository.owner,
      repo: repository.repo,
      pullNumber: pullRequestNumber,
      snapshot,
      verdict: evaluation.verdict,
      checkName: config.approval.requiredCheck,
      evaluatedAt,
      requiredChecks: config.requiredChecks,
      appliedWaivers: evaluation.appliedWaivers,
      getLatestStateFingerprint: async () => {
        if (evaluation.verdict !== "PASS") return finalSnapshot.stateFingerprint;
        const latest = await collector.collectPullRequest(collectInput);
        if (hasCollectionDrift(initialPrData, latest, trackBodyFreshness)) {
          return `stale-policy-or-paths:${snapshot.stateFingerprint}`;
        }
        return buildSnapshot(
          latest,
          evaluatedAt,
          config.approval.requiredCheck,
          options.normalizers,
        ).stateFingerprint;
      },
    });
    evaluation = { ...evaluation, verdict: publication.verdict };
    checkRunUrl = publication.htmlUrl;
  } catch (error) {
    let diagnostic = formatError(error);
    try {
      await publishErrorCheckRun(checksClient, {
        owner: repository.owner,
        repo: repository.repo,
        pullNumber: pullRequestNumber,
        headSha: snapshot.headSha,
        evaluatedAt,
        errorCode: "PUBLICATION_ERROR",
        errorMessage: diagnostic,
        checkName: config.approval.requiredCheck,
      });
    } catch (invalidationError) {
      diagnostic = sanitizeDiagnostic(
        `${diagnostic}; Blocking check publication also failed: ${formatError(invalidationError)}`,
      );
    }
    if (hasDedicatedToken || (hasExplicitApprovalClient && activeProviders.length > 0)) {
      try {
        const cleanupClient = createRuntimeApprovalClient(
          approvalToken,
          hasDedicatedToken,
          options,
        );
        const liveHeadSha = await cleanupClient.getHeadSha({
          owner: repository.owner,
          repo: repository.repo,
          pullNumber: pullRequestNumber,
        });
        if (liveHeadSha === snapshot.headSha) {
          await publishPullRequestApproval("none", cleanupClient, {
            owner: repository.owner,
            repo: repository.repo,
            pullNumber: pullRequestNumber,
            headSha: snapshot.headSha,
            verdict: "ERROR",
            pathEligible: false,
            checkRunUrl: "",
          });
        }
      } catch (cleanupError) {
        diagnostic = sanitizeDiagnostic(
          `${diagnostic}; Owned approval dismissal failed: ${formatError(cleanupError)}`,
        );
      }
    }
    return failBeforeSnapshot({
      env,
      repository: repository.fullName,
      pullRequestNumber,
      configPath,
      evaluatedAt,
      summary: `ERROR: Check publication failed (${diagnostic}).`,
      diagnostic,
    });
  }

  let approvalResult: ApprovalResult = {
    approvalStatus: "skipped_provider_none",
    provider: "none",
    headSha: evaluation.headSha,
    countsTowardBranchProtection: "unknown",
  };
  let approvalDiagnostic: string | undefined;

  if (activeProviders.length > 0) {
    const resolvedEffort = APPROVAL_EFFORT_MAP[risk.effort];
    let approvalClient: ApprovalClient | undefined;

    for (const providerName of activeProviders) {
      if (providerName === "github_app" && !hasDedicatedToken && !hasExplicitApprovalClient) {
        const missingTokenNote =
          "github_app: Provider requires a dedicated approval-token input; falling back to github-token is not supported.";
        approvalDiagnostic = approvalDiagnostic
          ? `${approvalDiagnostic}; ${missingTokenNote}`
          : missingTokenNote;
        approvalResult = {
          approvalStatus: "failed",
          provider: "github_app",
          headSha: evaluation.headSha,
          countsTowardBranchProtection: "unknown",
        };
        continue;
      }
      try {
        approvalClient ??= createRuntimeApprovalClient(approvalToken, hasDedicatedToken, options);
        const liveHeadSha = await approvalClient.getHeadSha({
          owner: repository.owner,
          repo: repository.repo,
          pullNumber: pullRequestNumber,
        });
        if (liveHeadSha !== evaluation.headSha) {
          const staleHeadNote = `${providerName}: Pull request head moved from ${evaluation.headSha} to ${liveHeadSha}; skipping approval update.`;
          approvalDiagnostic = sanitizeDiagnostic(
            approvalDiagnostic ? `${approvalDiagnostic}; ${staleHeadNote}` : staleHeadNote,
          );
          approvalResult = {
            approvalStatus: "failed",
            provider: providerName,
            headSha: evaluation.headSha,
            countsTowardBranchProtection: "unknown",
          };
          break;
        }
        const result = await publishPullRequestApproval(providerName, approvalClient, {
          owner: repository.owner,
          repo: repository.repo,
          pullNumber: pullRequestNumber,
          headSha: evaluation.headSha,
          verdict: evaluation.verdict,
          pathEligible: risk.canAutoApprove,
          checkRunUrl,
          resolvedEffort,
        });
        approvalResult = result;
        if (result.approvalStatus === "failed") {
          const failedStatusNote = `${providerName}: Provider returned failed approval status.`;
          approvalDiagnostic = approvalDiagnostic
            ? `${approvalDiagnostic}; ${failedStatusNote}`
            : failedStatusNote;
        } else {
          approvalDiagnostic = undefined;
          break;
        }
      } catch (error) {
        const errorNote = `${providerName}: ${formatError(error)}`;
        approvalDiagnostic = sanitizeDiagnostic(
          approvalDiagnostic ? `${approvalDiagnostic}; ${errorNote}` : errorNote,
        );
        approvalResult = {
          approvalStatus: "failed",
          provider: providerName,
          headSha: evaluation.headSha,
          countsTowardBranchProtection: "unknown",
        };
      }
    }
  } else if (hasDedicatedToken && (evaluation.verdict !== "PASS" || !risk.canAutoApprove)) {
    try {
      const cleanupClient = createRuntimeApprovalClient(approvalToken, hasDedicatedToken, options);
      const liveHeadSha = await cleanupClient.getHeadSha({
        owner: repository.owner,
        repo: repository.repo,
        pullNumber: pullRequestNumber,
      });
      if (liveHeadSha === evaluation.headSha) {
        approvalResult = await publishPullRequestApproval("none", cleanupClient, {
          owner: repository.owner,
          repo: repository.repo,
          pullNumber: pullRequestNumber,
          headSha: evaluation.headSha,
          verdict: evaluation.verdict,
          pathEligible: risk.canAutoApprove,
          checkRunUrl,
        });
      } else {
        approvalDiagnostic = sanitizeDiagnostic(
          `none: Pull request head moved from ${evaluation.headSha} to ${liveHeadSha}; skipping approval cleanup.`,
        );
        approvalResult = {
          approvalStatus: "failed",
          provider: "none",
          headSha: evaluation.headSha,
          countsTowardBranchProtection: "unknown",
        };
      }
    } catch (error) {
      approvalDiagnostic = formatError(error);
      approvalResult = {
        approvalStatus: "failed",
        provider: "none",
        headSha: evaluation.headSha,
        countsTowardBranchProtection: "unknown",
      };
    }
  }

  // Invariant: Allowlisted workflow_run completions trigger fresh Checks API collection.
  // Synthetic execution errors are not pushed on completion; observed checks determine the verdict.
  const checksReport = formatChecksReport(snapshot, {
    verdict: evaluation.verdict,
    evaluatedAt,
    requiredChecks: config.requiredChecks,
    appliedWaivers: evaluation.appliedWaivers,
  });

  const report = appendMetadataFooter({
    baseText: checksReport.output.text,
    configPath,
    policyVersion: initialPrData.policyVersion,
    headSha: evaluation.headSha,
    risk,
    evaluation,
    approvalResult,
    ...(approvalDiagnostic !== undefined ? { approvalDiagnostic } : {}),
  });

  writeActionOutput("verdict", evaluation.verdict, env);
  writeActionOutput("summary", checksReport.output.summary, env);
  writeActionOutput("approval-status", approvalResult.approvalStatus, env);
  appendStepSummary(report, env);

  const isBlockingVerdict =
    evaluation.verdict === "FAIL" ||
    evaluation.verdict === "STALE" ||
    evaluation.verdict === "ERROR";
  const exitCode: 0 | 1 = failFast && isBlockingVerdict ? 1 : 0;
  if (exitCode === 1) {
    process.exitCode = 1;
  }

  return {
    verdict: evaluation.verdict,
    summary: checksReport.output.summary,
    report,
    exitCode,
    skipped: false,
    skipReason: null,
    repository: repository.fullName,
    pullRequestNumber,
    headSha: evaluation.headSha,
    snapshot,
    riskTier: risk,
    evaluation,
    checksReport,
    approvalResult,
  };
}

/**
 * Determines whether the module should automatically execute `runAction()` on load.
 */
export function shouldAutoRun(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.MERGE_VERDICT_DISABLE_AUTORUN === "true") {
    return false;
  }
  if (env.MERGE_VERDICT_FORCE_AUTORUN === "true") {
    return true;
  }
  if (env.VITEST === "true" || env.NODE_ENV === "test") {
    return false;
  }
  return env.GITHUB_ACTIONS === "true";
}

/**
 * Invokes the provided action runner when `shouldAutoRun(env)` is true.
 */
export function executeIfAutoRun(
  env: NodeJS.ProcessEnv = process.env,
  runner: () => Promise<unknown> = () => runAction({ env }),
): void {
  if (shouldAutoRun(env)) {
    void runner().catch((error: unknown) => {
      appendStepSummary(
        `# Merge Verdict: ERROR\n\nUnhandled action error: ${formatError(error)}\n`,
        env,
      );
      process.exitCode = 1;
    });
  }
}

executeIfAutoRun(process.env);
