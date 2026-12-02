import { z } from "zod";
import type { GitHubConversationComment } from "../collector/github-collector.js";
import { canonicalizeCommitSha } from "../models/snapshot.js";

/**
 * Target scopes supported by head-SHA-pinned maintainer waivers.
 */
export type WaiverTargetType = "reviewer" | "finding";

/**
 * GitHub collaborator associations authorized to issue maintainer waivers.
 */
export type WaiverAuthorAssociation = "OWNER" | "MEMBER" | "COLLABORATOR";

/**
 * Validated audit record representing a maintainer waiver for a specific PR head SHA.
 */
export const MaintainerWaiverSchema = z.object({
  targetType: z.enum(["reviewer", "finding"]),
  targetId: z.string().trim().min(1),
  headSha: z.string().regex(/^[a-f0-9]{40}$/i),
  actor: z.string().trim().min(1),
  authorAssociation: z.enum(["OWNER", "MEMBER", "COLLABORATOR"]),
  reason: z.string().trim().min(1),
  commentId: z.number().int().positive(),
  createdAt: z.string().min(1),
});

/**
 * Authorized maintainer waiver parsed from PR conversation comments and pinned to one commit SHA.
 */
export type MaintainerWaiver = z.infer<typeof MaintainerWaiverSchema>;

const HEX_SHA_40 = /^[a-f0-9]{40}$/;

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function nextWhitespaceToken(
  text: string,
  startIndex: number,
): { readonly value: string; readonly endIndex: number } | null {
  let cursor = startIndex;
  while (cursor < text.length && /\s/.test(text.charAt(cursor))) {
    cursor++;
  }
  if (cursor >= text.length) {
    return null;
  }
  let tokenEnd = cursor;
  while (tokenEnd < text.length && !/\s/.test(text.charAt(tokenEnd))) {
    tokenEnd++;
  }
  return { value: text.slice(cursor, tokenEnd), endIndex: tokenEnd };
}

function normalizeWaiverTargetId(targetType: WaiverTargetType, rawTargetId: string): string {
  if (targetType === "reviewer") {
    return rawTargetId.toLowerCase();
  }
  const slashIndex = rawTargetId.indexOf("/");
  if (slashIndex > 0 && slashIndex < rawTargetId.length - 1) {
    return `${rawTargetId.slice(0, slashIndex).toLowerCase()}/${rawTargetId.slice(slashIndex + 1)}`;
  }
  return rawTargetId;
}

function parseWaiverCommand(line: string): {
  readonly targetType: WaiverTargetType;
  readonly targetId: string;
  readonly headSha: string;
  readonly reason: string;
} | null {
  const command = nextWhitespaceToken(line, 0);
  if (command?.value.toLowerCase() !== "/merge-verdict") {
    return null;
  }
  const action = nextWhitespaceToken(line, command.endIndex);
  if (action?.value.toLowerCase() !== "waive") {
    return null;
  }
  const scope = nextWhitespaceToken(line, action.endIndex);
  const scopeLower = scope?.value.toLowerCase();
  if (!scope || (scopeLower !== "reviewer" && scopeLower !== "finding")) {
    return null;
  }
  const target = nextWhitespaceToken(line, scope.endIndex);
  if (!target) {
    return null;
  }
  const shaKeyword = nextWhitespaceToken(line, target.endIndex);
  if (shaKeyword?.value.toLowerCase() !== "sha") {
    return null;
  }
  const shaToken = nextWhitespaceToken(line, shaKeyword.endIndex);
  if (!shaToken) {
    return null;
  }
  const normalizedSha = canonicalizeCommitSha(shaToken.value);
  if (!HEX_SHA_40.test(normalizedSha)) {
    return null;
  }
  const reasonFlag = nextWhitespaceToken(line, shaToken.endIndex);
  if (reasonFlag?.value.toLowerCase() !== "--reason") {
    return null;
  }
  const reason = line.slice(reasonFlag.endIndex).trim();
  if (reason.length === 0) {
    return null;
  }
  const targetType = scopeLower as WaiverTargetType;
  return {
    targetType,
    targetId: normalizeWaiverTargetId(targetType, target.value),
    headSha: normalizedSha,
    reason,
  };
}

function detectOpeningFence(trimmedLine: string): { char: string; length: number } | null {
  const fenceChar = trimmedLine.charAt(0);
  if (fenceChar !== "`" && fenceChar !== "~") {
    return null;
  }
  let length = 0;
  while (length < trimmedLine.length && trimmedLine.charAt(length) === fenceChar) {
    length++;
  }
  if (length < 3) {
    return null;
  }
  // CommonMark forbids additional backticks in a backtick fence info string, preventing inline snippets from trapping state.
  if (fenceChar === "`" && trimmedLine.indexOf("`", length) !== -1) {
    return null;
  }
  return { char: fenceChar, length };
}

function normalizeAssociation(value: string | null | undefined): WaiverAuthorAssociation | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toUpperCase();
  if (normalized === "OWNER" || normalized === "MEMBER" || normalized === "COLLABORATOR") {
    return normalized;
  }
  return null;
}

/**
 * Verifies that a conversation comment author is an authenticated human repository maintainer.
 */
export function isAuthorizedWaiverActor(comment: {
  readonly authorLogin: string | null;
  readonly authorType?: string | null;
  readonly authorAssociation?: string | null;
}): boolean {
  const login = typeof comment.authorLogin === "string" ? comment.authorLogin.trim() : "";
  if (login.length === 0 || login.toLowerCase().endsWith("[bot]")) {
    return false;
  }
  const authorType = typeof comment.authorType === "string" ? comment.authorType.trim() : "";
  if (authorType.toLowerCase() !== "user") {
    return false;
  }
  return normalizeAssociation(comment.authorAssociation) !== null;
}

function parseTimestampMs(timestamp: string): number {
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isNewerCandidate(
  candidate: { readonly waiver: MaintainerWaiver; readonly lineIndex: number },
  existing: { readonly waiver: MaintainerWaiver; readonly lineIndex: number },
): boolean {
  const candidateTime = parseTimestampMs(candidate.waiver.createdAt);
  const existingTime = parseTimestampMs(existing.waiver.createdAt);
  if (candidateTime !== existingTime) {
    return candidateTime > existingTime;
  }
  if (candidate.waiver.commentId !== existing.waiver.commentId) {
    return candidate.waiver.commentId > existing.waiver.commentId;
  }
  return candidate.lineIndex > existing.lineIndex;
}

/**
 * Extracts authorized maintainer waivers matching the current PR head SHA from conversation comments.
 * Commands inside Markdown fenced code blocks or blockquotes are ignored.
 */
export function parseMaintainerWaivers(
  comments: readonly GitHubConversationComment[],
  headSha: string,
): readonly MaintainerWaiver[] {
  const targetHeadSha = canonicalizeCommitSha(headSha.trim());
  if (!HEX_SHA_40.test(targetHeadSha)) {
    return [];
  }

  const latestByTarget = new Map<
    string,
    { readonly waiver: MaintainerWaiver; readonly lineIndex: number }
  >();

  for (const comment of comments) {
    if (!comment.body || !isAuthorizedWaiverActor(comment)) {
      continue;
    }
    const association = normalizeAssociation(comment.authorAssociation);
    const actor = comment.authorLogin?.trim() ?? "";
    if (!association || actor.length === 0) {
      continue;
    }

    let activeFenceChar = "";
    let activeFenceLength = 0;
    let inBlockquote = false;
    const lines = comment.body.split(/\r?\n/);

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const rawLine = lines[lineIndex] ?? "";
      const trimmed = rawLine.trim();
      const isIndentedCodeLine = rawLine.startsWith("    ") || /^ {0,3}\t/.test(rawLine);
      if (activeFenceLength > 0) {
        const isClosingFence =
          !isIndentedCodeLine &&
          trimmed.length >= activeFenceLength &&
          [...trimmed].every((character) => character === activeFenceChar);
        if (isClosingFence) {
          activeFenceChar = "";
          activeFenceLength = 0;
        }
        continue;
      }

      if (trimmed.length === 0) {
        inBlockquote = false;
        continue;
      }

      if (trimmed.startsWith(">")) {
        inBlockquote = true;
        continue;
      }

      // CommonMark treats >=4 leading spaces or leading tabs (outside 0-3 spaces) as indented code blocks, not fences or commands.
      if (isIndentedCodeLine) {
        continue;
      }

      const openingFence = detectOpeningFence(trimmed);
      if (openingFence !== null) {
        inBlockquote = false;
        activeFenceChar = openingFence.char;
        activeFenceLength = openingFence.length;
        continue;
      }

      if (inBlockquote) {
        continue;
      }

      const parsedCommand = parseWaiverCommand(trimmed);
      if (parsedCommand === null || parsedCommand.headSha !== targetHeadSha) {
        continue;
      }

      const { targetType, targetId, headSha: waivedSha, reason } = parsedCommand;

      const parsed = MaintainerWaiverSchema.safeParse({
        targetType,
        targetId,
        headSha: waivedSha,
        actor,
        authorAssociation: association,
        reason,
        commentId: comment.id,
        createdAt: comment.createdAt,
      });
      if (!parsed.success) {
        continue;
      }

      const key = `${targetType}:${targetId}`;
      const candidate = { waiver: parsed.data, lineIndex };
      const existing = latestByTarget.get(key);
      if (!existing || isNewerCandidate(candidate, existing)) {
        latestByTarget.set(key, candidate);
      }
    }
  }

  return [...latestByTarget.values()]
    .map((entry) => entry.waiver)
    .sort((left, right) => {
      const typeOrder = compareCodeUnits(left.targetType, right.targetType);
      return typeOrder !== 0 ? typeOrder : compareCodeUnits(left.targetId, right.targetId);
    });
}
