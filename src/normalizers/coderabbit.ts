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

const CODERABBIT_LOGINS = new Set(["coderabbitai", "coderabbitai[bot]"]);
const CODERABBIT_REPLY_MARKER = "<!-- This is an auto-generated reply by CodeRabbit -->";
const RATE_LIMIT_COMMENT_MARKER =
  "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->";
const RATE_LIMIT_PATTERNS = [
  /review limit reached/i,
  /review rate limited/i,
  /result:\s*rate limited/i,
  /rate limited by coderabbit\.ai/i,
  /free oss reviews/i,
  /free limit to reset/i,
];
const HORIZONTAL_RULE_PATTERN = /^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;

function isCodeRabbitAuthor(login: string | null): boolean {
  return login !== null && CODERABBIT_LOGINS.has(login.toLowerCase());
}

function isSubstantiveFreshReview(review: GitHubReviewSubmission, headSha: string): boolean {
  if (review.commitSha !== headSha) {
    return false;
  }
  if (review.state === "PENDING" || review.state === "DISMISSED") {
    return false;
  }
  if (review.state === "APPROVED" || review.state === "CHANGES_REQUESTED") {
    return true;
  }
  const trimmedBody = review.body?.trim() ?? "";
  if (trimmedBody.length === 0) {
    return false;
  }
  // Thread-resolution and reply reviews use COMMENTED with an auto-generated reply marker.
  return !trimmedBody.includes(CODERABBIT_REPLY_MARKER);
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
  const hasFreshSubstantiveReview = reviews.some((review) =>
    isSubstantiveFreshReview(review, input.headSha),
  );

  if (hasFreshSuccessCheck || hasFreshSubstantiveReview) {
    return null;
  }

  let checkText: string | undefined;
  if (checkRun?.conclusion === "neutral") {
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
    isCodeRabbitAuthor(c.authorLogin),
  );
  for (let i = comments.length - 1; i >= 0; i--) {
    const comment = comments[i];
    if (!comment?.body) {
      continue;
    }
    const timestamp = comment.updatedAt ?? comment.createdAt;
    if (!Number.isNaN(checkCompletedAt) && timestamp) {
      const commentUpdatedAt = Date.parse(timestamp);
      if (!Number.isNaN(commentUpdatedAt) && commentUpdatedAt < checkCompletedAt) {
        continue;
      }
    }
    if (
      comment.body.includes(RATE_LIMIT_COMMENT_MARKER) ||
      RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(comment.body ?? ""))
    ) {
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
  if (/critical|blocker|security vulnerability/i.test(body)) {
    return "BLOCKER";
  }
  if (/potential issue|bug|error|vulnerability/i.test(body)) {
    return "HIGH";
  }
  if (/refactor|optimization|performance|suggestion/i.test(body)) {
    return "MEDIUM";
  }
  if (/nitpick|style|trivial|typo/i.test(body)) {
    return "LOW";
  }
  return "MEDIUM";
}

function extractTitle(body: string, path: string | null, line: number | null): string {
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
  return path && line ? `CodeRabbit finding on ${path}:${line}` : "CodeRabbit finding";
}

function isSummaryComment(body: string): boolean {
  return (
    body.includes("<!-- This is an auto-generated comment: summarize by coderabbit.ai -->") ||
    body.includes("<!-- This is an auto-generated comment: walkthrough by coderabbit.ai -->") ||
    /^#+\s*(Summary|Walkthrough|Overview)/i.test(body.trim())
  );
}

function parseReviewBodyFindings(review: GitHubReviewSubmission): NormalizedFinding[] {
  const { body } = review;
  if (!body || isSummaryComment(body)) {
    return [];
  }

  const lines = body.split("\n");
  const findings: NormalizedFinding[] = [];
  let activeSection: "nitpick" | "outside_diff" | null = null;
  const sectionStack: ("nitpick" | "outside_diff" | null)[] = [];
  let itemIndex = 1;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const lower = trimmed.toLowerCase();

    if (lower.includes("<details")) {
      sectionStack.push(activeSection);
    }

    if (lower.includes("<summary") || trimmed.startsWith("#")) {
      if (lower.includes("nitpick")) {
        activeSection = "nitpick";
      } else if (lower.includes("outside diff") || lower.includes("actionable comment")) {
        activeSection = "outside_diff";
      } else if (
        lower.includes("review info") ||
        lower.includes("prompt to fix") ||
        lower.includes("commits") ||
        lower.includes("files ignored") ||
        lower.includes("files selected")
      ) {
        activeSection = null;
      }
      continue;
    }

    if (lower.includes("</details>")) {
      activeSection = sectionStack.pop() ?? null;
      continue;
    }

    if (!activeSection) {
      continue;
    }

    let itemText = trimmed;
    while (itemText.startsWith(">")) {
      itemText = itemText.slice(1).trim();
    }
    // Check before stripping list prefixes so spaced thematic breaks ("- - -", "* * *") are not truncated.
    if (HORIZONTAL_RULE_PATTERN.test(itemText)) {
      // Reserve the skipped separator's slot so subsequent real findings keep stable IDs for existing waivers.
      itemIndex++;
      continue;
    }
    if (itemText.startsWith("- [ ]") || itemText.startsWith("- [x]")) {
      continue;
    }
    itemText = itemText.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, "").trim();

    if (HORIZONTAL_RULE_PATTERN.test(itemText)) {
      itemIndex++;
      continue;
    }

    if (
      itemText.length > 0 &&
      !itemText.startsWith("<") &&
      !itemText.startsWith("```") &&
      !itemText.startsWith("`")
    ) {
      const severity: Severity = activeSection === "nitpick" ? "LOW" : parseSeverity(itemText);
      const isBlocking = severity === "BLOCKER" || severity === "HIGH" || severity === "MEDIUM";
      findings.push({
        id: `coderabbit_review_${review.id}_${itemIndex++}`,
        reviewerId: "coderabbitai",
        title: extractTitle(itemText, null, null),
        description: itemText,
        severity,
        isBlocking,
        isResolved: !isBlocking,
      });
    }
  }

  return findings;
}

/**
 * Normalizes CodeRabbit review signals, check runs, and inline findings.
 *
 * @param input Pull request collection data.
 * @returns Normalized reviewer execution record for CodeRabbit.
 */
export function normalizeCodeRabbitReviewer(input: NormalizerInput): ReviewerExecutionRecord {
  const { headSha } = input;
  const checkRun = input.checkRuns?.find((c) => c.name.toLowerCase() === "coderabbit");
  const reviews = input.reviews?.filter((r) => isCodeRabbitAuthor(r.reviewerLogin)) ?? [];
  const threads =
    input.reviewThreads?.filter((t) => {
      const firstComment = t.comments[0];
      return firstComment ? isCodeRabbitAuthor(firstComment.authorLogin) : false;
    }) ?? [];

  const evaluatedCommitSha = checkRun?.commitSha ?? reviews[reviews.length - 1]?.commitSha ?? null;

  const isFresh = evaluatedCommitSha === headSha;

  const rateLimitEvidence = findRateLimitEvidence(checkRun, reviews, input);
  if (rateLimitEvidence !== null) {
    const rateLimitedAt = rateLimitEvidence.timestamp;
    const rateLimitWindow = classifyRateLimitWindow(rateLimitEvidence.text);
    return {
      reviewerId: "coderabbitai",
      reviewerName: "CodeRabbit",
      status: "RATE_LIMITED",
      evaluatedCommitSha,
      isFresh: false,
      verdict: "NONE",
      summary: "CodeRabbit review limit reached.",
      ...(rateLimitedAt ? { rateLimitedAt } : {}),
      rateLimitWindow,
      findings: [],
      checkRunConclusion: checkRun?.conclusion ?? "neutral",
    };
  }

  const findings: NormalizedFinding[] = [];
  for (const thread of threads) {
    const firstComment = thread.comments[0];
    if (!firstComment || isSummaryComment(firstComment.body)) {
      continue;
    }

    const severity = parseSeverity(firstComment.body);
    const isBlocking =
      !thread.isResolved &&
      (severity === "BLOCKER" || severity === "HIGH" || severity === "MEDIUM");
    const lineRange = resolveThreadLineRange(thread);
    const finding: NormalizedFinding = {
      id: thread.id,
      reviewerId: "coderabbitai",
      threadId: thread.id,
      title: extractTitle(firstComment.body, thread.path, lineRange.lineNumber ?? null),
      description: firstComment.body,
      severity,
      isBlocking,
      isResolved: thread.isResolved,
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
    findings.push(finding);
  }

  for (const review of reviews) {
    if (review.commitSha === evaluatedCommitSha) {
      findings.push(...parseReviewBodyFindings(review));
    }
  }

  let status: ReviewerStatus = "PENDING";
  let verdict: ReviewerVerdict = "NONE";

  const latestReview = reviews[reviews.length - 1];
  const hasUnresolvedBlockingFindings = findings.some((f) => f.isBlocking && !f.isResolved);
  const isChangesRequested =
    latestReview?.state === "CHANGES_REQUESTED" || hasUnresolvedBlockingFindings;

  if (!checkRun && reviews.length === 0 && threads.length === 0) {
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
    const currentReviews = reviews.filter(
      (review) =>
        review.commitSha === headSha && review.state !== "COMMENTED" && review.state !== "PENDING",
    );
    const currentReview = currentReviews[currentReviews.length - 1];
    verdict =
      currentReview?.state === "CHANGES_REQUESTED" || hasUnresolvedBlockingFindings
        ? "CHANGES_REQUESTED"
        : "NONE";
  } else if (checkRun && checkRun.conclusion !== "success") {
    status = "FAILED";
    verdict =
      checkRun.conclusion === "failure" || isChangesRequested ? "CHANGES_REQUESTED" : "NONE";
  } else if (latestReview?.state === "PENDING") {
    status = "PENDING";
    verdict = "NONE";
  } else {
    status = "COMPLETED";
    if (isChangesRequested) {
      verdict = "CHANGES_REQUESTED";
    } else {
      verdict = "APPROVE";
    }
  }

  return {
    reviewerId: "coderabbitai",
    reviewerName: "CodeRabbit",
    status,
    evaluatedCommitSha,
    isFresh,
    verdict,
    summary: checkRun?.output.summary ?? undefined,
    findings,
    checkRunConclusion: checkRun?.conclusion ?? null,
  };
}

/**
 * Adapter export for CodeRabbit normalizer.
 */
export const codeRabbitNormalizer: ReviewerNormalizer = {
  reviewerId: "coderabbitai",
  reviewerName: "CodeRabbit",
  normalize: normalizeCodeRabbitReviewer,
};
