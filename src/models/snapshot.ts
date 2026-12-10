import { createHash } from "node:crypto";
import { z } from "zod";
import { CheckRunRecordSchema } from "./check-run.js";
import { ReviewerExecutionRecordSchema } from "./reviewer.js";

/**
 * Zod schema validating an immutable pull request review snapshot.
 */
export const ReviewSnapshotSchema = z.object({
  repository: z.string().min(1),
  pullRequestNumber: z.number().int().positive(),
  headSha: z.string().min(1),
  baseSha: z.string().min(1),
  isDraft: z.boolean(),
  stateFingerprint: z.string().min(1),
  reviewers: z.record(z.string(), ReviewerExecutionRecordSchema),
  unresolvedThreadCount: z.number().int().nonnegative(),
  blockingDecisionCount: z.number().int().nonnegative(),
  checkRuns: z.record(z.string(), CheckRunRecordSchema),
  capturedAt: z.string().datetime(),
});

/**
 * Immutable pull request review snapshot.
 */
export type ReviewSnapshot = z.infer<typeof ReviewSnapshotSchema>;

/**
 * Mutable comment metadata used by the atomic pre-flight guard.
 */
export interface FingerprintComment {
  readonly id: string | number;
  readonly updatedAt: string | null;
  readonly bodyDigest: string | null;
  readonly authorPermission?: string | null;
}

/** Input fields required to compute a deterministic state fingerprint. */
export interface StateFingerprintInput {
  readonly conversationComments?: readonly FingerprintComment[];
  readonly reviewThreads?: readonly {
    readonly id: string;
    readonly isResolved: boolean;
    readonly isOutdated: boolean;
    readonly resolvedByLogin: string | null;
    readonly comments: readonly FingerprintComment[];
  }[];
  readonly headSha: string;
  readonly unresolvedThreadCount: number;
  readonly blockingDecisionCount: number;
  readonly reviewers: Readonly<Record<string, z.infer<typeof ReviewerExecutionRecordSchema>>>;
  readonly checkRuns: Readonly<Record<string, z.infer<typeof CheckRunRecordSchema>>>;
}

const HEX_SHA_40 = /^[a-f0-9]{40}$/i;

/**
 * Canonicalizes a 40-character hexadecimal Git commit SHA to lowercase.
 *
 * @param sha Commit SHA or synthetic identifier.
 * @returns Lowercase SHA when valid 40-character hex; otherwise returns input unchanged.
 */
export function canonicalizeCommitSha(sha: string): string {
  return HEX_SHA_40.test(sha) ? sha.toLowerCase() : sha;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Computes a deterministic SHA-256 fingerprint from snapshot state components.
 *
 * @param input State snapshot data fields.
 * @returns 64-character lowercase hexadecimal SHA-256 hash string.
 */
export function computeStateFingerprint(input: StateFingerprintInput): string {
  const sortedReviewerEntries = Object.entries(input.reviewers).sort(([keyA], [keyB]) =>
    compareCodeUnits(keyA, keyB),
  );

  const normalizedReviewers = sortedReviewerEntries.map(([, rev]) => {
    const sortedFindings = [...rev.findings]
      .sort((a, b) => {
        const idComparison = compareCodeUnits(a.id, b.id);
        if (idComparison !== 0) {
          return idComparison;
        }
        const pathComparison = compareCodeUnits(a.filePath ?? "", b.filePath ?? "");
        if (pathComparison !== 0) {
          return pathComparison;
        }
        const lineComparison = (a.lineNumber ?? 0) - (b.lineNumber ?? 0);
        if (lineComparison !== 0) {
          return lineComparison;
        }
        return compareCodeUnits(a.title, b.title);
      })
      .map((finding) => ({
        id: finding.id,
        title: finding.title,
        description: finding.description,
        severity: finding.severity,
        isBlocking: finding.isBlocking,
        isResolved: finding.isResolved,
        resolvedBy: finding.resolvedBy ?? null,
        acknowledgedCommitSha: finding.acknowledgedCommitSha ?? null,
        threadId: finding.threadId ?? null,
        filePath: finding.filePath ?? null,
        lineNumber: finding.lineNumber ?? null,
      }));

    return {
      reviewerId: rev.reviewerId,
      status: rev.status,
      evaluatedCommitSha: rev.evaluatedCommitSha,
      isFresh: rev.isFresh,
      verdict: rev.verdict,
      checkRunConclusion: rev.checkRunConclusion,
      ...(rev.rateLimitedAt !== undefined ? { rateLimitedAt: rev.rateLimitedAt } : {}),
      ...(rev.rateLimitWindow !== undefined ? { rateLimitWindow: rev.rateLimitWindow } : {}),
      findings: sortedFindings,
    };
  });

  const sortedCheckRunEntries = Object.entries(input.checkRuns).sort(([keyA], [keyB]) =>
    compareCodeUnits(keyA, keyB),
  );

  const normalizedCheckRuns = sortedCheckRunEntries.map(([, run]) => ({
    name: run.name,
    status: run.status,
    conclusion: run.conclusion,
    commitSha: run.commitSha,
  }));

  const normalizeComments = (comments: readonly FingerprintComment[]) =>
    comments
      .map(({ id, updatedAt, bodyDigest, authorPermission }) => ({
        id,
        updatedAt,
        bodyDigest,
        ...(authorPermission === undefined ? {} : { authorPermission }),
      }))
      .sort((a, b) => compareCodeUnits(String(a.id), String(b.id)));
  const conversationComments = normalizeComments(input.conversationComments ?? []);
  const reviewThreads = (input.reviewThreads ?? [])
    .map((thread) => ({
      id: thread.id,
      isResolved: thread.isResolved,
      isOutdated: thread.isOutdated,
      resolvedByLogin: thread.resolvedByLogin,
      comments: normalizeComments(thread.comments),
    }))
    .sort((a, b) => compareCodeUnits(a.id, b.id));

  const canonicalPayload = JSON.stringify({
    headSha: input.headSha,
    conversationComments,
    reviewThreads,
    unresolvedThreadCount: input.unresolvedThreadCount,
    blockingDecisionCount: input.blockingDecisionCount,
    reviewers: normalizedReviewers,
    checkRuns: normalizedCheckRuns,
  });

  return createHash("sha256").update(canonicalPayload).digest("hex");
}

/**
 * Input fields for creating a validated review snapshot.
 */
export type CreateReviewSnapshotInput = Omit<ReviewSnapshot, "stateFingerprint" | "capturedAt"> & {
  readonly stateFingerprint?: string;
  readonly capturedAt?: string;
};

const CreateReviewSnapshotInputSchema = ReviewSnapshotSchema.omit({
  stateFingerprint: true,
  capturedAt: true,
}).extend({
  stateFingerprint: z.string().min(1).optional(),
  capturedAt: z.string().datetime().optional(),
});

/**
 * Constructs and validates a complete ReviewSnapshot with computed fingerprint.
 *
 * @param input Snapshot values with optional stateFingerprint and capturedAt.
 * @returns Fully validated ReviewSnapshot object.
 * @throws {z.ZodError} If any field violates ReviewSnapshotSchema constraints.
 */
export function createReviewSnapshot(input: CreateReviewSnapshotInput): ReviewSnapshot {
  const validatedInput = CreateReviewSnapshotInputSchema.parse(input);
  const capturedAt = validatedInput.capturedAt ?? new Date().toISOString();
  const stateFingerprint =
    validatedInput.stateFingerprint ??
    computeStateFingerprint({
      headSha: validatedInput.headSha,
      unresolvedThreadCount: validatedInput.unresolvedThreadCount,
      blockingDecisionCount: validatedInput.blockingDecisionCount,
      reviewers: validatedInput.reviewers,
      checkRuns: validatedInput.checkRuns,
    });

  return ReviewSnapshotSchema.parse({
    ...validatedInput,
    capturedAt,
    stateFingerprint,
  });
}
