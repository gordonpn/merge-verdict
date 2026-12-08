import { z } from "zod";
import type {
  GitHubConversationComment,
  GitHubReviewThread,
} from "../collector/github-collector.js";
import { digestCommentBody, isTrustedPrAgentCheckRun } from "../collector/pr-agent-provenance.js";
import type { NormalizedFinding } from "../models/finding.js";
import type { ReviewerExecutionRecord, ReviewerStatus } from "../models/reviewer.js";
import { canonicalizeCommitSha } from "../models/snapshot.js";
import type { NormalizerInput, ReviewerNormalizer } from "./types.js";
import { resolveThreadLineRange, stripMarkdownPunctuation } from "./utils.js";

const PR_AGENT_LOGINS = new Set(["github-actions", "github-actions[bot]"]);
const INLINE_PR_AGENT_LOGINS = new Set([
  "github-actions",
  "github-actions[bot]",
  "pr-agent",
  "pr-agent[bot]",
]);
const REVIEW_MARKER = "<!-- pr-agent:review:full -->";
const STATE_MARKER = "<!-- pr-agent-review-state:v1";
const INLINE_DEDUP_MARKER = "<!-- pr-agent-dedup:";
const INLINE_LOCATION_MARKER = "<!-- pr-agent-key-issue-location:";
const StateFindingSchema = z.object({
  finding_id: z.string().min(1),
  body: z.string(),
  path: z.string().nullish(),
  line_start: z.number().int().nullish(),
  line_end: z.number().int().nullish(),
  state: z.string(),
});
const StateSchema = z.object({
  schema_version: z.literal(1),
  last_run: z.object({
    head_sha: z
      .string()
      .regex(/^[a-f0-9]{40}$/i)
      .transform((sha) => canonicalizeCommitSha(sha)),
    complete: z.boolean(),
  }),
  findings: z.array(StateFindingSchema),
});

interface StateCommentSpan {
  readonly start: number;
  readonly commentEnd: number | undefined;
  readonly state: z.infer<typeof StateSchema> | undefined;
}

interface AnalyzedPrAgentComment {
  readonly comment: GitHubConversationComment;
  readonly body: string;
  readonly stateSpan: StateCommentSpan | undefined;
  readonly state: z.infer<typeof StateSchema> | undefined;
  readonly sha: string | undefined;
  readonly fresh: boolean;
}

function skipAsciiWhitespace(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length && /\s/.test(text[cursor] ?? "")) {
    cursor++;
  }
  return cursor;
}

function scanJsonObjectEnd(
  text: string,
  jsonStart: number,
): { readonly jsonEnd?: number; readonly fallbackEnd?: number } {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = jsonStart; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return { jsonEnd: i + 1 };
      }
    } else if (text.startsWith("-->", i)) {
      return { fallbackEnd: i + 3 };
    }
  }

  return {};
}

function scanStateComment(body: string): StateCommentSpan | undefined {
  const start = body.indexOf(STATE_MARKER);
  if (start < 0) return undefined;
  const cursor = skipAsciiWhitespace(body, start + STATE_MARKER.length);
  if (body[cursor] !== "{") {
    const closeIndex = body.indexOf("-->", cursor);
    return {
      start,
      commentEnd: closeIndex >= 0 ? closeIndex + 3 : undefined,
      state: undefined,
    };
  }

  const { jsonEnd, fallbackEnd } = scanJsonObjectEnd(body, cursor);
  if (jsonEnd === undefined) {
    return { start, commentEnd: fallbackEnd, state: undefined };
  }

  const afterJson = skipAsciiWhitespace(body, jsonEnd);
  if (!body.startsWith("-->", afterJson)) {
    const closeIndex = body.indexOf("-->", afterJson);
    return {
      start,
      commentEnd: closeIndex >= 0 ? closeIndex + 3 : undefined,
      state: undefined,
    };
  }

  try {
    const value: unknown = JSON.parse(body.slice(cursor, jsonEnd));
    const parsed = StateSchema.safeParse(value);
    return {
      start,
      commentEnd: afterJson + 3,
      state: parsed.success ? parsed.data : undefined,
    };
  } catch {
    return {
      start,
      commentEnd: afterJson + 3,
      state: undefined,
    };
  }
}

function extractListItemText(line: string): string | undefined {
  const trimmed = line.trim();
  if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
    const text = trimmed.slice(2).trim();
    return text.length > 0 ? text : undefined;
  }
  const dotIndex = trimmed.indexOf(". ");
  if (dotIndex > 0 && dotIndex <= 3 && /^\d+$/.test(trimmed.slice(0, dotIndex))) {
    const text = trimmed.slice(dotIndex + 2).trim();
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

function ticketFindings(
  body: string,
  commentId: number,
  stateSpan: StateCommentSpan | undefined,
): NormalizedFinding[] {
  // State JSON is a separate artifact, not visible ticket-compliance Markdown.
  const markdown =
    stateSpan === undefined
      ? body
      : body.slice(0, stateSpan.start) +
        (stateSpan.commentEnd === undefined ? "" : body.slice(stateSpan.commentEnd));
  const afterHeading = markdown.split(/Ticket compliance analysis/i)[1];
  if (!afterHeading) return [];
  const section = afterHeading.split(/<\/td\s*>|<\/table\s*>|\r?\n[ \t]*## /i)[0];
  if (!section) return [];

  const items: string[] = [];
  let nonCompliant = false;
  let inItem = false;

  for (const line of section.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      inItem = false;
      continue;
    }

    const clean = stripMarkdownPunctuation(line).trim();
    if (/^Non-compliant requirements:?$/i.test(clean)) {
      nonCompliant = true;
      inItem = false;
      continue;
    }
    if (/^(?:Compliant requirements|Requires further human verification)\b:?/i.test(clean)) {
      nonCompliant = false;
      inItem = false;
      continue;
    }

    const text = extractListItemText(line);
    if (text !== undefined) {
      if (!nonCompliant || /^(?:none\.?|n\/a)$/i.test(text)) {
        inItem = false;
        continue;
      }
      items.push(text);
      inItem = true;
      continue;
    }

    const isTicketHeading =
      trimmed.startsWith("**[") ||
      /^#{1,6}\s+\[/.test(trimmed) ||
      /^\[[^\]]+\]\([^)]+\)\s*[-:]\s*(?:PR Code Verified|Partially compliant|Not compliant|Compliant)/i.test(
        clean,
      ) ||
      (!inItem && clean.startsWith("["));
    if (isTicketHeading) {
      nonCompliant = false;
      inItem = false;
      continue;
    }

    if (nonCompliant && inItem) {
      const lastIndex = items.length - 1;
      if (lastIndex >= 0) {
        items[lastIndex] = `${items[lastIndex]} ${trimmed}`;
      }
    }
  }

  return items.map((description, index) => ({
    id: `pr-agent-${commentId}-ticket-${index + 1}`,
    reviewerId: "pr-agent",
    title: description.slice(0, 120),
    description,
    severity: "HIGH",
    isBlocking: true,
    isResolved: false,
  }));
}

function commentTime(comment: GitHubConversationComment): number {
  const parsed = Date.parse(comment.updatedAt ?? comment.createdAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function analyzeComment(
  comment: GitHubConversationComment,
  repository: string | undefined,
  normalizedHeadSha: string,
): AnalyzedPrAgentComment {
  const body = comment.body ?? "";
  const stateSpan = scanStateComment(body);
  const state = stateSpan?.state;
  const header = body.match(
    /Review updated until commit\s+https:\/\/github\.com\/([^\s/]+\/[^\s/]+)\/commit\/([a-f0-9]{40})\b/i,
  );
  const headerSha =
    header?.[1] && repository && header[1].toLowerCase() === repository.toLowerCase()
      ? canonicalizeCommitSha(header[2] ?? "")
      : undefined;
  const sha = body.includes(STATE_MARKER) ? state?.last_run.head_sha : headerSha;
  const fresh = sha !== undefined && sha === normalizedHeadSha;

  return { comment, body, stateSpan, state, sha, fresh };
}

function isPrAgentAuthor(login: string | null): boolean {
  return login !== null && PR_AGENT_LOGINS.has(login.trim().toLowerCase());
}

function isInlinePrAgentAuthor(login: string | null): boolean {
  return login !== null && INLINE_PR_AGENT_LOGINS.has(login.trim().toLowerCase());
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

function isTrustedResolver(login: string | null, repoOwner: string | null): boolean {
  return repoOwner !== null && login !== null && login.trim().toLowerCase() === repoOwner;
}

function normalizeFindingText(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

function hasPrAgentInlineMarker(body: string): boolean {
  return body.includes(INLINE_DEDUP_MARKER) || body.includes(INLINE_LOCATION_MARKER);
}

function stripTrailingInlineMarkers(body: string): string {
  let current = normalizeFindingText(body);
  while (current.endsWith("-->")) {
    const markerStart = current.lastIndexOf("<!--");
    if (markerStart < 0) {
      break;
    }
    const comment = current.slice(markerStart);
    if (
      !comment.endsWith("-->") ||
      comment.slice(0, -3).includes("-->") ||
      (!comment.startsWith(INLINE_DEDUP_MARKER) && !comment.startsWith(INLINE_LOCATION_MARKER))
    ) {
      break;
    }
    current = current.slice(0, markerStart).trim();
  }
  return current;
}

interface CandidateInlineThread {
  readonly thread: GitHubReviewThread;
  readonly normalizedBody: string;
  readonly startLine: number | undefined;
  readonly endLine: number | undefined;
}

function collectCandidateInlineThreads(
  reviewThreads: readonly GitHubReviewThread[] | undefined,
  normalizedHeadSha: string,
): CandidateInlineThread[] {
  const result: CandidateInlineThread[] = [];
  for (const thread of reviewThreads ?? []) {
    if (thread.isOutdated) {
      continue;
    }
    const firstComment = thread.comments[0];
    if (
      !firstComment ||
      !isInlinePrAgentAuthor(firstComment.authorLogin) ||
      !hasPrAgentInlineMarker(firstComment.body) ||
      !firstComment.commitSha ||
      canonicalizeCommitSha(firstComment.commitSha) !== normalizedHeadSha
    ) {
      continue;
    }
    const normalizedBody = stripTrailingInlineMarkers(firstComment.body);
    if (normalizedBody.length === 0) {
      continue;
    }
    const lineRange = resolveThreadLineRange(thread);
    result.push({
      thread,
      normalizedBody,
      startLine: lineRange.startLineNumber ?? lineRange.lineNumber,
      endLine: lineRange.lineNumber,
    });
  }
  return result;
}

function resolveFindingLineRange(
  finding: z.infer<typeof StateFindingSchema>,
): { readonly start: number; readonly end: number } | "invalid" | undefined {
  const start =
    typeof finding.line_start === "number" && finding.line_start > 0
      ? finding.line_start
      : undefined;
  const end =
    typeof finding.line_end === "number" && finding.line_end > 0 ? finding.line_end : undefined;
  if (start !== undefined && end !== undefined) {
    return start <= end ? { start, end } : "invalid";
  }
  if (start !== undefined) {
    return { start, end: start };
  }
  if (end !== undefined) {
    return { start: end, end };
  }
  return undefined;
}

function findReconciledThread(
  finding: z.infer<typeof StateFindingSchema>,
  candidates: readonly CandidateInlineThread[],
  repoOwner: string | null,
): GitHubReviewThread | undefined {
  const normalizedBody = normalizeFindingText(finding.body);
  if (normalizedBody.length === 0 || candidates.length === 0) {
    return undefined;
  }
  const findingRange = resolveFindingLineRange(finding);
  if (findingRange === "invalid") {
    return undefined;
  }

  const matches = candidates.filter((candidate) => {
    if (candidate.normalizedBody !== normalizedBody) {
      return false;
    }
    if (finding.path && candidate.thread.path !== finding.path) {
      return false;
    }
    if (findingRange !== undefined) {
      if (candidate.startLine === undefined || candidate.endLine === undefined) {
        return false;
      }
      return candidate.startLine <= findingRange.end && candidate.endLine >= findingRange.start;
    }
    return true;
  });

  if (matches.length !== 1) {
    return undefined;
  }
  const matched = matches[0]?.thread;
  if (!matched?.isResolved || !isTrustedResolver(matched.resolvedByLogin, repoOwner)) {
    return undefined;
  }
  return matched;
}

/**
 * Normalizes PR-Agent comments and workflow checks into a reviewer execution record.
 *
 * @param input Pull request collection data.
 * @returns Normalized reviewer execution record for PR-Agent.
 */
export function normalizePrAgentReviewer(input: NormalizerInput): ReviewerExecutionRecord {
  const normalizedHeadSha = canonicalizeCommitSha(input.headSha);
  const candidates = (input.conversationComments ?? [])
    .filter(
      (c) =>
        isPrAgentAuthor(c.authorLogin) &&
        (c.body?.includes(REVIEW_MARKER) || c.body?.includes(STATE_MARKER)),
    )
    .sort((a, b) => commentTime(b) - commentTime(a) || b.id - a.id)
    .map((c) => analyzeComment(c, input.repository, normalizedHeadSha));

  const provenance = input.prAgentProvenance;
  const provenanceProvided = provenance !== undefined;
  const verifiedProvenance =
    provenance?.status === "verified" &&
    provenance.commentId !== null &&
    provenance.bodyDigest !== null &&
    provenance.headSha !== null &&
    canonicalizeCommitSha(provenance.headSha) === normalizedHeadSha
      ? {
          commentId: provenance.commentId,
          bodyDigest: provenance.bodyDigest.toLowerCase(),
        }
      : null;

  const verifiedCandidate = verifiedProvenance
    ? candidates.find(
        (c) =>
          c.comment.id === verifiedProvenance.commentId &&
          (c.comment.bodyDigest ?? digestCommentBody(c.body)).toLowerCase() ===
            verifiedProvenance.bodyDigest,
      )
    : undefined;

  const provenCommentTrusted = provenanceProvided ? verifiedCandidate !== undefined : true;
  const selected = verifiedCandidate ?? candidates.find((c) => c.fresh) ?? candidates[0];
  const comment = selected?.comment;
  const body = selected?.body ?? "";
  const stateSpan = selected?.stateSpan;
  const state = selected?.state;
  const sha = selected?.sha;
  const fresh = selected?.fresh ?? false;
  const isStaleComment = sha !== undefined && !fresh;

  const check = input.checkRuns
    ?.filter((c) => isTrustedPrAgentCheckRun(c))
    .sort((a, b) => b.id - a.id)[0];

  const repoOwner = getRepositoryOwner(input.repository);
  const candidateThreads = collectCandidateInlineThreads(input.reviewThreads, normalizedHeadSha);
  const findings: NormalizedFinding[] =
    comment && !isStaleComment ? ticketFindings(body, comment.id, stateSpan) : [];
  if (!isStaleComment) {
    for (const finding of state?.findings ?? []) {
      const normalizedState = finding.state.toUpperCase();
      const stateResolved = normalizedState === "RESOLVED" || normalizedState === "FIXED";
      const matchedThread =
        stateResolved || !provenCommentTrusted
          ? undefined
          : findReconciledThread(finding, candidateThreads, repoOwner);
      const resolved = stateResolved || matchedThread !== undefined;
      findings.push({
        id: `pr-agent-${finding.finding_id}`,
        reviewerId: "pr-agent",
        title:
          stripMarkdownPunctuation(finding.body.split("\n")[0] ?? "PR-Agent finding").slice(
            0,
            120,
          ) || "PR-Agent finding",
        description: finding.body,
        severity: "MEDIUM",
        isBlocking: !resolved,
        isResolved: resolved,
        ...(matchedThread ? { threadId: matchedThread.id } : {}),
        ...(matchedThread?.resolvedByLogin ? { resolvedBy: matchedThread.resolvedByLogin } : {}),
        ...(finding.path ? { filePath: finding.path } : {}),
        ...(finding.line_start && finding.line_start > 0 ? { lineNumber: finding.line_start } : {}),
      });
    }
  }

  let status: ReviewerStatus = sha ? (fresh ? "COMPLETED" : "STALE") : "PENDING";
  let evaluatedCommitSha = sha ?? null;
  if (fresh && state?.last_run.complete === false) status = "PENDING";
  if (provenanceProvided && !provenCommentTrusted && fresh) {
    status = "PENDING";
    evaluatedCommitSha = null;
  }
  const checkMatchesHead =
    check !== undefined && canonicalizeCommitSha(check.commitSha) === normalizedHeadSha;
  if (check && !isStaleComment && (!fresh || checkMatchesHead)) {
    evaluatedCommitSha = canonicalizeCommitSha(check.commitSha);
    if (!checkMatchesHead) status = "STALE";
    else if (check.status !== "completed") status = "PENDING";
    else if (!["success", "neutral", "skipped"].includes(check.conclusion ?? "")) status = "FAILED";
    else if (!fresh || (provenanceProvided && !provenCommentTrusted)) {
      // A successful workflow cannot establish missing or unverified review provenance.
      status = comment ? "PENDING" : "SKIPPED";
      if (comment) evaluatedCommitSha = null;
    }
  }

  return {
    reviewerId: "pr-agent",
    reviewerName: "PR-Agent",
    status,
    evaluatedCommitSha,
    isFresh:
      evaluatedCommitSha !== null &&
      canonicalizeCommitSha(evaluatedCommitSha) === normalizedHeadSha,
    verdict:
      status === "STALE"
        ? "NONE"
        : findings.some((f) => f.isBlocking && !f.isResolved)
          ? "CHANGES_REQUESTED"
          : status === "COMPLETED"
            ? "APPROVE"
            : "NONE",
    findings,
    checkRunConclusion: check?.conclusion ?? null,
  };
}

/**
 * Adapter export for PR-Agent reviewer normalizer.
 */
export const prAgentNormalizer: ReviewerNormalizer = {
  reviewerId: "pr-agent",
  reviewerName: "PR-Agent",
  normalize: normalizePrAgentReviewer,
};
