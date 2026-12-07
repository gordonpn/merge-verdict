import type { GitHubCheckRun, GitHubReviewSubmission } from "../collector/github-collector.js";
import type { NormalizedFinding } from "../models/finding.js";
import type {
  ReviewerExecutionRecord,
  ReviewerStatus,
  ReviewerVerdict,
} from "../models/reviewer.js";
import type { Severity } from "../models/severity.js";
import type { NormalizerInput, ReviewerNormalizer } from "./types.js";
import {
  classifyRateLimitWindow,
  parseIsoTimestamp,
  rateLimitCheckTimestamp,
  resolveThreadLineRange,
  stripMarkdownPunctuation,
} from "./utils.js";

const SOURCERY_LOGINS = new Set(["sourcery-ai", "sourcery-ai[bot]"]);
const RATE_LIMIT_PATTERNS = [
  /review budget/i,
  /diff characters for the last \d+ days/i,
  /intent=rate_limit_hit/i,
  /rate limit/i,
  /review limit/i,
];

function isSourceryAuthor(login: string | null): boolean {
  return login !== null && SOURCERY_LOGINS.has(login.toLowerCase());
}

function getRepositoryOwner(repository?: string): string | null {
  if (!repository) {
    return null;
  }
  const parts = repository.trim().split("/");
  const owner = parts[0]?.trim().toLowerCase();
  const repo = parts[1]?.trim();
  return parts.length === 2 && owner && repo ? owner : null;
}

function findRateLimitEvidence(
  checkRun: GitHubCheckRun | undefined,
  reviews: readonly GitHubReviewSubmission[],
  input: NormalizerInput,
): { readonly text: string; readonly timestamp: string | undefined } | null {
  const hasFreshSuccessCheck =
    checkRun?.status === "completed" &&
    checkRun.conclusion === "success" &&
    checkRun.commitSha === input.headSha;
  const latestReview = reviews[reviews.length - 1];
  const hasFreshReview = latestReview?.commitSha === input.headSha;

  if (hasFreshSuccessCheck || hasFreshReview) {
    return null;
  }

  let checkText: string | undefined;
  if (checkRun && (checkRun.conclusion === "skipped" || checkRun.conclusion === "neutral")) {
    const textToCheck = `${checkRun.output.title ?? ""} ${checkRun.output.summary ?? ""} ${
      checkRun.output.text ?? ""
    }`;
    if (RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(textToCheck))) {
      checkText = textToCheck;
    }
  }

  const checkCompletedAt = checkRun?.completedAt ? Date.parse(checkRun.completedAt) : Number.NaN;
  const anchorTimestamp = rateLimitCheckTimestamp(checkRun, input.headSha, RATE_LIMIT_PATTERNS);
  const comments = (input.conversationComments ?? []).filter((c) =>
    isSourceryAuthor(c.authorLogin),
  );
  for (let i = comments.length - 1; i >= 0; i--) {
    const comment = comments[i];
    if (!comment?.body) {
      continue;
    }
    const timestamp = comment.updatedAt ?? comment.createdAt;
    if (!Number.isNaN(checkCompletedAt) && timestamp) {
      const commentTime = Date.parse(timestamp);
      if (!Number.isNaN(commentTime) && commentTime < checkCompletedAt) {
        continue;
      }
    }
    if (RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(comment.body ?? ""))) {
      return {
        text: comment.body,
        timestamp: anchorTimestamp !== undefined ? parseIsoTimestamp(timestamp) : undefined,
      };
    }
  }

  return checkText === undefined
    ? null
    : {
        text: checkText,
        timestamp: anchorTimestamp,
      };
}

function parseSeverity(body: string): Severity {
  if (/\bHigh\b/i.test(body)) {
    return "HIGH";
  }
  if (/\bMedium\b/i.test(body)) {
    return "MEDIUM";
  }
  if (/\bLow\b/i.test(body)) {
    return "LOW";
  }
  return "MEDIUM";
}

function parseAcknowledgedCommitSha(
  comments: readonly { authorLogin: string | null; body: string }[],
  repoOwner: string | null,
): string | undefined {
  for (const comment of [...comments].reverse()) {
    const isAllowedAuthor =
      isSourceryAuthor(comment.authorLogin) ||
      Boolean(repoOwner && comment.authorLogin?.trim().toLowerCase() === repoOwner);
    if (!isAllowedAuthor) {
      continue;
    }
    const match = comment.body.match(
      /(?:Addressed|Resolved)\s+in\s+(?:commit\s+)?\[?([a-f0-9]{7,40})\]?/i,
    );
    if (match?.[1]) {
      return match[1];
    }
  }
  return undefined;
}

function extractTitle(body: string, path: string | null, line: number | null): string {
  const match = body.match(/(?:High|Medium|Low)\s*[·•-]\s*([^\n\r]+)/i);
  if (match?.[1]) {
    return match[1].trim();
  }
  const lines = body
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  for (const lineText of lines) {
    if (lineText.startsWith("<!--") || lineText.startsWith("#") || lineText.startsWith(">")) {
      continue;
    }
    const clean = stripMarkdownPunctuation(lineText);
    if (clean.length > 0) {
      return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean;
    }
  }
  return path && line ? `Sourcery finding on ${path}:${line}` : "Sourcery finding";
}

/**
 * Normalizes Sourcery review signals, check runs, and inline findings.
 *
 * @param input Pull request collection data.
 * @returns Normalized reviewer execution record for Sourcery.
 */
export function normalizeSourceryReviewer(input: NormalizerInput): ReviewerExecutionRecord {
  const { headSha } = input;
  const checkRun = input.checkRuns?.find((c) => c.name.toLowerCase() === "sourcery review");
  const reviews = input.reviews?.filter((r) => isSourceryAuthor(r.reviewerLogin)) ?? [];
  const threads =
    input.reviewThreads?.filter((t) => {
      const firstComment = t.comments[0];
      return firstComment ? isSourceryAuthor(firstComment.authorLogin) : false;
    }) ?? [];

  const evaluatedCommitSha = checkRun?.commitSha ?? reviews[reviews.length - 1]?.commitSha ?? null;

  const isFresh = evaluatedCommitSha === headSha;
  const repoOwner = getRepositoryOwner(input.repository);

  const findings: NormalizedFinding[] = [];
  for (const thread of threads) {
    const firstComment = thread.comments[0];
    if (!firstComment) {
      continue;
    }

    const severity = parseSeverity(firstComment.body);
    const acknowledgedSha = parseAcknowledgedCommitSha(thread.comments, repoOwner);
    const knownCommitShas = new Set(
      [input.headSha, ...(input.ancestorCommitShas ?? [])].map((sha) => sha.toLowerCase()),
    );
    const matchingCommitShas = acknowledgedSha
      ? [...knownCommitShas].filter((sha) => sha.startsWith(acknowledgedSha.toLowerCase()))
      : [];
    const isMaintainerResolver = Boolean(
      repoOwner &&
        thread.resolvedByLogin &&
        thread.resolvedByLogin.trim().toLowerCase() === repoOwner,
    );
    const isSourceryResolver = isSourceryAuthor(thread.resolvedByLogin ?? null);
    const isAcknowledgedInAncestry = Boolean(acknowledgedSha && matchingCommitShas.length === 1);
    const isResolved =
      thread.isResolved &&
      (isMaintainerResolver ||
        (isSourceryResolver && !acknowledgedSha) ||
        isAcknowledgedInAncestry);
    const isBlocking = !isResolved && (severity === "HIGH" || severity === "MEDIUM");
    const lineRange = resolveThreadLineRange(thread);

    const finding: NormalizedFinding = {
      id: thread.id,
      reviewerId: "sourcery-ai",
      threadId: thread.id,
      title: extractTitle(firstComment.body, thread.path, lineRange.lineNumber ?? null),
      description: firstComment.body,
      severity,
      isBlocking,
      isResolved,
    };
    if (thread.path) {
      finding.filePath = thread.path;
    }
    if (lineRange.startLineNumber !== undefined) {
      finding.startLineNumber = lineRange.startLineNumber;
    }
    if (lineRange.lineNumber !== undefined) {
      finding.lineNumber = lineRange.lineNumber;
    }
    if (thread.resolvedByLogin) {
      finding.resolvedBy = thread.resolvedByLogin;
    }
    if (acknowledgedSha) {
      finding.acknowledgedCommitSha = acknowledgedSha;
    }
    findings.push(finding);
  }

  let status: ReviewerStatus = "PENDING";
  let verdict: ReviewerVerdict = "NONE";

  const latestReview = reviews[reviews.length - 1];
  const hasUnresolvedBlockingFindings = findings.some((f) => f.isBlocking && !f.isResolved);
  const isChangesRequested =
    latestReview?.state === "CHANGES_REQUESTED" || hasUnresolvedBlockingFindings;
  const rateLimitEvidence = findRateLimitEvidence(checkRun, reviews, input);
  const rateLimited = rateLimitEvidence !== null;
  const rateLimitedAt = rateLimitEvidence?.timestamp;
  const rateLimitWindow =
    rateLimitEvidence !== null ? classifyRateLimitWindow(rateLimitEvidence.text) : undefined;

  if (rateLimited && (!checkRun || checkRun.commitSha === headSha)) {
    status = "RATE_LIMITED";
    verdict = isChangesRequested ? "CHANGES_REQUESTED" : "NONE";
  } else if (!checkRun && reviews.length === 0 && threads.length === 0) {
    status = "PENDING";
    verdict = "NONE";
  } else if (!isFresh) {
    status = "STALE";
    verdict = "NONE";
  } else if (checkRun && checkRun.status !== "completed") {
    status = "PENDING";
    verdict = "NONE";
  } else if (checkRun && checkRun.conclusion === "skipped") {
    status = "SKIPPED";
    verdict = isChangesRequested ? "CHANGES_REQUESTED" : "NONE";
  } else if (checkRun && checkRun.conclusion !== "success") {
    status = "FAILED";
    verdict =
      checkRun.conclusion === "failure" || isChangesRequested ? "CHANGES_REQUESTED" : "NONE";
  } else {
    status = "COMPLETED";
    if (isChangesRequested) {
      verdict = "CHANGES_REQUESTED";
    } else {
      verdict = "APPROVE";
    }
  }

  return {
    reviewerId: "sourcery-ai",
    reviewerName: "Sourcery",
    status,
    evaluatedCommitSha,
    isFresh,
    verdict,
    ...(status === "RATE_LIMITED" && rateLimitedAt ? { rateLimitedAt } : {}),
    ...(status === "RATE_LIMITED" && rateLimitWindow ? { rateLimitWindow } : {}),
    summary: checkRun?.output.summary ?? undefined,
    findings,
    checkRunConclusion: checkRun?.conclusion ?? null,
  };
}

/**
 * Adapter export for Sourcery normalizer.
 */
export const sourceryNormalizer: ReviewerNormalizer = {
  reviewerId: "sourcery-ai",
  reviewerName: "Sourcery",
  normalize: normalizeSourceryReviewer,
};
