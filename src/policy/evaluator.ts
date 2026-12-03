import type { MergeVerdictConfig } from "../models/config.js";
import type { ReviewerExecutionRecord } from "../models/reviewer.js";
import { canonicalizeCommitSha, type ReviewSnapshot } from "../models/snapshot.js";
import {
  isQualifiedFindingTarget,
  type MaintainerWaiver,
  MaintainerWaiverSchema,
} from "./waivers.js";

export type PolicyVerdict = "PASS" | "PENDING" | "FAIL" | "STALE" | "ERROR";
export interface PolicyReason {
  readonly condition: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  readonly outcome: Exclude<PolicyVerdict, "PASS">;
  readonly code: string;
  readonly subject: string;
}
export interface PolicyEvaluationInput {
  readonly snapshot: ReviewSnapshot;
  readonly config: MergeVerdictConfig;
  readonly finalSnapshot: { headSha: string; stateFingerprint: string };
  readonly executionErrors: readonly string[];
  readonly repositoryRules: readonly { id: string; satisfied: boolean }[];
  readonly codeEvidenceSatisfied?: boolean;
  readonly unresolvedThreadIds?: readonly string[];
  readonly blockingSeverityThreshold?: "HIGH" | "MEDIUM" | "LOW";
  readonly permittedCheckConclusions?: Readonly<Record<string, readonly ("neutral" | "skipped")[]>>;
  readonly waivers?: readonly MaintainerWaiver[];
}
export interface PolicyEvaluation {
  readonly verdict: PolicyVerdict;
  readonly headSha: string;
  readonly stateFingerprint: string;
  readonly reasons: readonly PolicyReason[];
  readonly exemptedReviewerIds: readonly string[];
  readonly appliedWaivers: readonly MaintainerWaiver[];
  readonly approvalEligibility: "undetermined";
}
function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

function sameCommitSha(left: string | null | undefined, right: string): boolean {
  return (
    left !== null &&
    left !== undefined &&
    canonicalizeCommitSha(left) === canonicalizeCommitSha(right)
  );
}

function isRateLimitExempt(
  reviewer: ReviewerExecutionRecord | undefined,
  snapshot: ReviewSnapshot,
  config: MergeVerdictConfig,
): boolean {
  if (
    reviewer?.status !== "RATE_LIMITED" ||
    !config.allowAdvisoryExemptions ||
    !reviewer.rateLimitedAt ||
    reviewer.verdict === "CHANGES_REQUESTED" ||
    reviewer.findings.some((finding) => finding.isBlocking && !finding.isResolved)
  ) {
    return false;
  }
  if (!sameCommitSha(reviewer.evaluatedCommitSha, snapshot.headSha)) {
    return false;
  }
  if (!Number.isFinite(config.rateLimitTimeoutMinutes) || config.rateLimitTimeoutMinutes <= 0) {
    return false;
  }
  let effectiveTimeoutMinutes = config.rateLimitTimeoutMinutes;
  if (
    reviewer.rateLimitWindow === "long_window" &&
    config.longWindowRateLimitTimeoutMinutes !== undefined
  ) {
    if (
      !Number.isFinite(config.longWindowRateLimitTimeoutMinutes) ||
      config.longWindowRateLimitTimeoutMinutes < 0 ||
      config.longWindowRateLimitTimeoutMinutes > config.rateLimitTimeoutMinutes
    ) {
      return false;
    }
    effectiveTimeoutMinutes = config.longWindowRateLimitTimeoutMinutes;
  }
  const capturedAtMs = Date.parse(snapshot.capturedAt);
  const rateLimitedAtMs = Date.parse(reviewer.rateLimitedAt);
  if (!Number.isFinite(capturedAtMs) || !Number.isFinite(rateLimitedAtMs)) {
    return false;
  }
  return capturedAtMs - rateLimitedAtMs >= effectiveTimeoutMinutes * 60_000;
}

/**
 * Evaluates already normalized evidence without I/O or publication.
 * Config must come from the protected base revision. Callers must supply all
 * execution errors, custom-rule results, and a freshly collected final identity.
 * Precedence is ERROR > STALE > FAIL > PENDING > PASS. Approval eligibility is
 * deliberately unresolved here because path risk resolution is a separate stage.
 */
export function evaluatePolicy(input: PolicyEvaluationInput): PolicyEvaluation {
  const { snapshot, config } = input;
  const reasons: PolicyReason[] = [];
  const add = (
    condition: PolicyReason["condition"],
    outcome: PolicyReason["outcome"],
    code: string,
    subject: string,
  ): void => {
    reasons.push({ condition, outcome, code, subject });
  };

  const reviewerWaivers = new Map<string, MaintainerWaiver>();
  const findingWaivers = new Map<string, MaintainerWaiver>();
  for (const rawWaiver of input.waivers ?? []) {
    const parsed = MaintainerWaiverSchema.safeParse(rawWaiver);
    if (!parsed.success) continue;
    const waiver = parsed.data;
    if (waiver.actor.toLowerCase().endsWith("[bot]")) continue;
    if (!sameCommitSha(waiver.headSha, snapshot.headSha)) continue;
    if (waiver.targetType === "reviewer") {
      reviewerWaivers.set(waiver.targetId.toLowerCase(), waiver);
    } else {
      findingWaivers.set(waiver.targetId, waiver);
    }
  }
  const appliedWaiverMap = new Map<string, MaintainerWaiver>();
  const markWaiverApplied = (waiver: MaintainerWaiver): void => {
    appliedWaiverMap.set(`${waiver.targetType}:${waiver.targetId}`, waiver);
  };

  for (const name of [...new Set(config.requiredChecks)].sort()) {
    const run = ownValue(snapshot.checkRuns, name);
    if (!run || !sameCommitSha(run.commitSha, snapshot.headSha)) {
      add(1, "PENDING", "CHECK_MISSING_OR_STALE", name);
    } else if (run.status !== "completed") {
      add(1, "PENDING", "CHECK_INCOMPLETE", name);
    } else if (run.conclusion === null) {
      add(1, "ERROR", "CHECK_CONCLUSION_MISSING", name);
    } else if (run.conclusion !== "success") {
      const conclusion = run.conclusion;
      const permitted =
        (conclusion === "neutral" || conclusion === "skipped") &&
        ownValue(input.permittedCheckConclusions, name)?.includes(conclusion);
      if (!permitted) add(1, "FAIL", "CHECK_FAILED", name);
    }
  }
  const requiredReviewers = [...new Set(config.requiredReviewers)].sort();
  const exemptedReviewerSet = new Set(
    requiredReviewers.filter((id) =>
      isRateLimitExempt(ownValue(snapshot.reviewers, id), snapshot, config),
    ),
  );
  const emittedExecutionFailures = new Set<string>();
  for (const id of requiredReviewers) {
    const reviewer = ownValue(snapshot.reviewers, id);
    if (reviewer?.status === "FAILED") {
      add(2, "ERROR", "REVIEWER_EXECUTION_FAILED", id);
      emittedExecutionFailures.add(id);
    } else if (reviewer?.status !== "COMPLETED" && !exemptedReviewerSet.has(id)) {
      const waiver = reviewerWaivers.get(id.toLowerCase());
      if (waiver) markWaiverApplied(waiver);
      else add(2, "PENDING", "REVIEWER_INCOMPLETE", id);
    }
  }
  const groupOutcomes = config.requiredReviewerGroups
    .map((group) => {
      const members = [...new Set(group.reviewers)].sort();
      const subject = group.name ?? members.join(",");
      return { group, members, subject };
    })
    .sort((left, right) =>
      left.subject < right.subject ? -1 : left.subject > right.subject ? 1 : 0,
    )
    .map(({ group, members, subject }) => {
      const completedFresh: string[] = [];
      const completedStale: string[] = [];
      const exemptable: string[] = [];
      const waivable: { readonly id: string; readonly waiver: MaintainerWaiver }[] = [];
      const failed: string[] = [];

      for (const id of members) {
        const reviewer = ownValue(snapshot.reviewers, id);
        if (reviewer?.status === "FAILED") {
          failed.push(id);
          continue;
        }
        const isCurrentCompleted =
          reviewer?.status === "COMPLETED" &&
          reviewer.isFresh &&
          sameCommitSha(reviewer.evaluatedCommitSha, snapshot.headSha);
        if (isCurrentCompleted) {
          completedFresh.push(id);
          continue;
        }
        if (reviewer?.status === "COMPLETED") {
          completedStale.push(id);
        }
        if (isRateLimitExempt(reviewer, snapshot, config)) {
          exemptable.push(id);
          continue;
        }
        const waiver = reviewerWaivers.get(id.toLowerCase());
        if (waiver) {
          waivable.push({ id, waiver });
        }
      }

      const consumed = new Set<string>(completedFresh);
      for (const id of exemptable) {
        if (consumed.size >= group.minCompleted) break;
        consumed.add(id);
        exemptedReviewerSet.add(id);
      }
      for (const entry of waivable) {
        if (consumed.size >= group.minCompleted) break;
        consumed.add(entry.id);
        markWaiverApplied(entry.waiver);
      }

      const quorumMet = consumed.size >= group.minCompleted;
      const failedSet = new Set(failed);
      const hasStaleUnsatisfied =
        !quorumMet &&
        members.some((id) => {
          if (consumed.has(id) || failedSet.has(id)) return false;
          const reviewer = ownValue(snapshot.reviewers, id);
          return (
            reviewer !== undefined &&
            (!reviewer.isFresh ||
              !sameCommitSha(reviewer.evaluatedCommitSha, snapshot.headSha) ||
              reviewer.status === "STALE")
          );
        });

      if (!quorumMet) {
        if (members.length - failed.length < group.minCompleted) {
          for (const failedId of failed) {
            if (!emittedExecutionFailures.has(failedId)) {
              add(2, "ERROR", "REVIEWER_EXECUTION_FAILED", failedId);
              emittedExecutionFailures.add(failedId);
            }
          }
        } else if (new Set([...consumed, ...completedStale]).size < group.minCompleted) {
          add(2, "PENDING", "REVIEWER_GROUP_INCOMPLETE", subject);
        }
      }

      return { subject, quorumMet, hasStaleUnsatisfied, members };
    });
  const unresolvedFindingIdCounts = new Map<string, number>();
  for (const id of Object.keys(snapshot.reviewers).sort()) {
    const reviewer = ownValue(snapshot.reviewers, id);
    if (!reviewer) continue;
    for (const finding of reviewer.findings) {
      if (finding.isResolved) continue;
      unresolvedFindingIdCounts.set(
        finding.id,
        (unresolvedFindingIdCounts.get(finding.id) ?? 0) + 1,
      );
    }
  }
  const resolveFindingWaiver = (
    reviewerId: string,
    findingId: string,
  ): MaintainerWaiver | undefined => {
    const qualified = findingWaivers.get(`${reviewerId.toLowerCase()}/${findingId}`);
    if (qualified) return qualified;
    if (isQualifiedFindingTarget(findingId)) return undefined;
    return (unresolvedFindingIdCounts.get(findingId) ?? 0) === 1
      ? findingWaivers.get(findingId)
      : undefined;
  };
  const coveredThreads = new Set<string>();
  for (const id of Object.keys(snapshot.reviewers).sort()) {
    const reviewer = ownValue(snapshot.reviewers, id);
    if (!reviewer) continue;
    const reviewerWaiver = reviewerWaivers.get(id.toLowerCase());
    for (const finding of [...reviewer.findings].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    )) {
      if (finding.isResolved) continue;
      if (finding.threadId) coveredThreads.add(finding.threadId);
      const severityBlocks =
        finding.severity === "BLOCKER" ||
        finding.severity === "HIGH" ||
        (finding.severity === "MEDIUM" && input.blockingSeverityThreshold !== "HIGH") ||
        (input.blockingSeverityThreshold === "LOW" && finding.severity === "LOW");
      if (finding.isBlocking || severityBlocks || !config.allowAdvisoryExemptions) {
        if (finding.threadId === undefined) {
          const waiver = resolveFindingWaiver(id, finding.id) ?? reviewerWaiver;
          if (waiver) {
            markWaiverApplied(waiver);
            continue;
          }
        }
        add(3, "FAIL", "UNRESOLVED_FINDING", finding.id);
      }
    }
  }
  const unresolvedThreadIds = input.unresolvedThreadIds ?? [];
  const distinctThreadIds = new Set(unresolvedThreadIds);
  if (
    distinctThreadIds.size !== snapshot.unresolvedThreadCount ||
    distinctThreadIds.size !== unresolvedThreadIds.length
  ) {
    add(3, "FAIL", "UNRESOLVED_THREAD_IDENTITIES_MISSING_OR_INCONSISTENT", "threads");
  }
  for (const id of [...distinctThreadIds].sort()) {
    if (!coveredThreads.has(id)) add(3, "FAIL", "UNCLASSIFIED_UNRESOLVED_THREADS", id);
  }
  if (snapshot.blockingDecisionCount > 0)
    add(4, "FAIL", "ACTIVE_BLOCKING_DECISIONS", String(snapshot.blockingDecisionCount));
  const allConfiguredReviewers = [
    ...new Set([...requiredReviewers, ...groupOutcomes.flatMap((entry) => entry.members)]),
  ].sort();
  for (const id of allConfiguredReviewers) {
    if (ownValue(snapshot.reviewers, id)?.verdict === "CHANGES_REQUESTED") {
      const waiver = reviewerWaivers.get(id.toLowerCase());
      if (waiver) markWaiverApplied(waiver);
      else add(4, "FAIL", "CHANGES_REQUESTED", id);
    }
  }
  for (const id of requiredReviewers) {
    const reviewer = ownValue(snapshot.reviewers, id);
    if (
      reviewer &&
      !exemptedReviewerSet.has(id) &&
      (!reviewer.isFresh ||
        !sameCommitSha(reviewer.evaluatedCommitSha, snapshot.headSha) ||
        reviewer.status === "STALE")
    ) {
      const waiver = reviewerWaivers.get(id.toLowerCase());
      if (waiver) markWaiverApplied(waiver);
      else add(5, "PENDING", "REVIEWER_STALE", id);
    }
  }
  for (const outcome of groupOutcomes) {
    if (!outcome.quorumMet && outcome.hasStaleUnsatisfied) {
      add(5, "PENDING", "REVIEWER_GROUP_STALE", outcome.subject);
    }
  }
  if (
    !sameCommitSha(input.finalSnapshot.headSha, snapshot.headSha) ||
    input.finalSnapshot.stateFingerprint !== snapshot.stateFingerprint
  ) {
    add(6, "STALE", "SNAPSHOT_CHANGED", snapshot.headSha);
  }
  for (const error of [...input.executionErrors].sort()) add(7, "ERROR", "EXECUTION_ERROR", error);
  if (config.verification.requireCodeEvidence && input.codeEvidenceSatisfied !== true) {
    add(
      8,
      input.codeEvidenceSatisfied === false ? "FAIL" : "PENDING",
      input.codeEvidenceSatisfied === false ? "CODE_EVIDENCE_UNSATISFIED" : "CODE_EVIDENCE_MISSING",
      "code-evidence",
    );
  }
  for (const rule of [...input.repositoryRules].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )) {
    if (!rule.satisfied) add(8, "FAIL", "REPOSITORY_RULE_UNSATISFIED", rule.id);
  }
  const appliedWaivers = [...appliedWaiverMap.values()].sort((left, right) => {
    if (left.targetType !== right.targetType) {
      return left.targetType < right.targetType ? -1 : 1;
    }
    return left.targetId < right.targetId ? -1 : left.targetId > right.targetId ? 1 : 0;
  });
  const verdict =
    (["ERROR", "STALE", "FAIL", "PENDING"] as const).find((outcome) =>
      reasons.some((reason) => reason.outcome === outcome),
    ) ?? "PASS";
  return {
    verdict,
    headSha: snapshot.headSha,
    stateFingerprint: snapshot.stateFingerprint,
    reasons,
    exemptedReviewerIds: [...exemptedReviewerSet].sort(),
    appliedWaivers,
    approvalEligibility: "undetermined",
  };
}
