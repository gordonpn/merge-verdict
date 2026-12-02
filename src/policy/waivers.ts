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
const WAIVER_COMMAND_PATTERN =
  /^\/merge-verdict\s+waive\s+(reviewer|finding)\s+(\S+)\s+sha\s+([a-f0-9]{40})\s+--reason\s+(.+)$/i;

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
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
    const lines = comment.body.split(/\r?\n/);

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const trimmed = (lines[lineIndex] ?? "").trim();
      if (activeFenceLength > 0) {
        const isClosingFence =
          trimmed.length >= activeFenceLength &&
          [...trimmed].every((character) => character === activeFenceChar);
        if (isClosingFence) {
          activeFenceChar = "";
          activeFenceLength = 0;
        }
        continue;
      }

      const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
      if (fenceMatch?.[1]) {
        activeFenceChar = fenceMatch[1].charAt(0);
        activeFenceLength = fenceMatch[1].length;
        continue;
      }

      if (trimmed.length === 0 || trimmed.startsWith(">")) {
        continue;
      }

      const match = trimmed.match(WAIVER_COMMAND_PATTERN);
      if (!match?.[1] || !match[2] || !match[3] || !match[4]) {
        continue;
      }

      const targetType = match[1].toLowerCase() as WaiverTargetType;
      const rawTargetId = match[2].trim();
      const targetId = targetType === "reviewer" ? rawTargetId.toLowerCase() : rawTargetId;
      const waivedSha = canonicalizeCommitSha(match[3].trim());
      const reason = match[4].trim();

      if (waivedSha !== targetHeadSha || targetId.length === 0 || reason.length === 0) {
        continue;
      }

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
