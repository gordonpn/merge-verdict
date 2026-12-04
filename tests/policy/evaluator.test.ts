import { describe, expect, it } from "vitest";
import { createDefaultConfig } from "../../src/models/config.js";
import { createReviewSnapshot, type ReviewSnapshot } from "../../src/models/snapshot.js";
import { normalizeCopilotReviewer } from "../../src/normalizers/copilot.js";
import { evaluatePolicy, type PolicyEvaluationInput } from "../../src/policy/evaluator.js";
import type { MaintainerWaiver } from "../../src/policy/waivers.js";

type Fixture = { -readonly [K in keyof PolicyEvaluationInput]: PolicyEvaluationInput[K] };

function input(): Fixture {
  const config = createDefaultConfig();
  config.requiredChecks = ["test"];
  config.requiredReviewers = ["reviewer"];
  const snapshot: ReviewSnapshot = {
    repository: "owner/repo",
    pullRequestNumber: 1,
    headSha: "head",
    baseSha: "base",
    isDraft: false,
    stateFingerprint: "fingerprint",
    capturedAt: "2026-11-11T00:00:00Z",
    unresolvedThreadCount: 0,
    blockingDecisionCount: 0,
    checkRuns: {
      test: { name: "test", status: "completed", conclusion: "success", commitSha: "head" },
    },
    reviewers: {
      reviewer: {
        reviewerId: "reviewer",
        reviewerName: "Reviewer",
        status: "COMPLETED",
        evaluatedCommitSha: "head",
        isFresh: true,
        verdict: "APPROVE",
        findings: [],
        checkRunConclusion: "success",
      },
    },
  };
  return {
    codeEvidenceSatisfied: true,
    config,
    snapshot,
    finalSnapshot: { headSha: "head", stateFingerprint: "fingerprint" },
    executionErrors: [],
    repositoryRules: [],
  };
}

function check(value: Fixture) {
  const run = value.snapshot.checkRuns.test;
  if (!run) throw new Error("Test fixture requires the test check");
  return run;
}
function reviewer(value: Fixture) {
  const record = value.snapshot.reviewers.reviewer;
  if (!record) throw new Error("Test fixture requires the reviewer");
  return record;
}

describe("evaluatePolicy decision matrix", () => {
  it("retains stale reasons alongside unrecoverable execution errors", () => {
    const value = input();
    value.config.requiredReviewers = [];
    value.config.requiredReviewerGroups = [
      { name: "mixed", reviewers: ["reviewer", "fallback", "pending"], minCompleted: 2 },
    ];
    const original = reviewer(value);
    original.status = "FAILED";
    value.snapshot.reviewers.fallback = { ...original, reviewerId: "fallback" };
    value.snapshot.reviewers.pending = {
      ...original,
      reviewerId: "pending",
      status: "PENDING",
      isFresh: false,
      evaluatedCommitSha: "older",
    };

    const result = evaluatePolicy(value);

    expect(result.verdict).toBe("ERROR");
    expect(result.reasons).toEqual([
      { condition: 2, outcome: "ERROR", code: "REVIEWER_EXECUTION_FAILED", subject: "fallback" },
      { condition: 2, outcome: "ERROR", code: "REVIEWER_EXECUTION_FAILED", subject: "reviewer" },
      { condition: 5, outcome: "PENDING", code: "REVIEWER_GROUP_STALE", subject: "mixed" },
    ]);
  });

  it("evaluates overlapping pools independently with deterministic group ordering", () => {
    const value = input();
    value.config.requiredReviewers = [];
    value.config.requiredReviewerGroups = [
      { name: "z", reviewers: ["reviewer"], minCompleted: 1 },
      { name: "a", reviewers: ["reviewer"], minCompleted: 1 },
      { reviewers: ["reviewer"], minCompleted: 1 },
    ];

    const result = evaluatePolicy(value);

    expect(result.verdict).toBe("PASS");
    expect(result.reasons).toEqual([]);
  });

  it("uses only the exemptions needed for a group and never repeats strict failure reasons", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.config.requiredReviewers = [];
    value.config.requiredReviewerGroups = [
      { reviewers: ["reviewer", "fallback"], minCompleted: 1 },
    ];
    const original = reviewer(value);
    original.status = "RATE_LIMITED";
    original.verdict = "NONE";
    original.rateLimitedAt = "2026-11-10T00:00:00Z";
    value.snapshot.reviewers.fallback = { ...original, reviewerId: "fallback" };

    expect(evaluatePolicy(value)).toMatchObject({
      verdict: "PASS",
      exemptedReviewerIds: ["fallback"],
    });

    value.config.requiredReviewers = ["reviewer"];
    original.status = "FAILED";
    const fallback = value.snapshot.reviewers.fallback;
    if (!fallback) throw new Error("Fixture requires fallback");
    fallback.status = "FAILED";
    const failed = evaluatePolicy(value);
    expect(failed.verdict).toBe("ERROR");
    expect(
      failed.reasons
        .filter((reason) => reason.code === "REVIEWER_EXECUTION_FAILED")
        .map((reason) => reason.subject),
    ).toEqual(["reviewer", "fallback"]);
  });

  it.each(["missing", "pending"])(
    "counts a waived stale group member once with %s fallback",
    (fallback) => {
      const value = input();
      const sha = "a".repeat(40);
      value.snapshot.headSha = sha;
      value.finalSnapshot.headSha = sha;
      check(value).commitSha = sha;
      value.config.requiredReviewers = [];
      value.config.requiredReviewerGroups = [
        { name: "pair", reviewers: ["reviewer", "fallback"], minCompleted: 2 },
      ];
      const original = reviewer(value);
      original.isFresh = false;
      original.evaluatedCommitSha = "older";
      if (fallback === "pending")
        value.snapshot.reviewers.fallback = {
          ...original,
          reviewerId: "fallback",
          status: "PENDING",
          isFresh: true,
          evaluatedCommitSha: sha,
          verdict: "NONE",
        };
      const waiver: MaintainerWaiver = {
        targetType: "reviewer",
        targetId: "reviewer",
        headSha: sha,
        actor: "owner",
        authorAssociation: "OWNER",
        reason: "Accepted stale evidence",
        commentId: 901,
        createdAt: "2026-11-11T00:00:00Z",
      };

      const result = evaluatePolicy({ ...value, waivers: [waiver] });

      expect(result.verdict).toBe("PENDING");
      expect(result.reasons).toContainEqual({
        condition: 2,
        outcome: "PENDING",
        code: "REVIEWER_GROUP_INCOMPLETE",
        subject: "pair",
      });
      expect(result.appliedWaivers).toEqual([waiver]);
    },
  );

  it("lets one waived stale member satisfy a group quorum", () => {
    const value = input();
    const sha = "a".repeat(40);
    value.snapshot.headSha = sha;
    value.finalSnapshot.headSha = sha;
    check(value).commitSha = sha;
    value.config.requiredReviewers = [];
    value.config.requiredReviewerGroups = [
      { name: "pair", reviewers: ["reviewer"], minCompleted: 1 },
    ];
    const original = reviewer(value);
    original.status = "COMPLETED";
    original.isFresh = false;
    original.evaluatedCommitSha = "older";
    original.verdict = "APPROVE";
    const waiver: MaintainerWaiver = {
      targetType: "reviewer",
      targetId: "reviewer",
      headSha: sha,
      actor: "owner",
      authorAssociation: "OWNER",
      reason: "Accepted stale evidence",
      commentId: 902,
      createdAt: "2026-11-11T00:00:00Z",
    };

    const result = evaluatePolicy({ ...value, waivers: [waiver] });

    expect(result.verdict).toBe("PASS");
    expect(result.reasons).toEqual([]);
    expect(result.appliedWaivers).toEqual([waiver]);
  });

  it("applies one waiver when a stale CHANGES_REQUESTED member is both required and consumed for quorum", () => {
    const value = input();
    const sha = "b".repeat(40);
    value.snapshot.headSha = sha;
    value.finalSnapshot.headSha = sha;
    check(value).commitSha = sha;
    value.config.requiredReviewers = ["reviewer"];
    value.config.requiredReviewerGroups = [
      { name: "pair", reviewers: ["reviewer"], minCompleted: 1 },
    ];
    const original = reviewer(value);
    original.status = "COMPLETED";
    original.isFresh = false;
    original.evaluatedCommitSha = "older";
    original.verdict = "CHANGES_REQUESTED";
    const waiver: MaintainerWaiver = {
      targetType: "reviewer",
      targetId: "reviewer",
      headSha: sha,
      actor: "owner",
      authorAssociation: "OWNER",
      reason: "Accepted the stale request changes",
      commentId: 903,
      createdAt: "2026-11-11T00:00:00Z",
    };

    const result = evaluatePolicy({ ...value, waivers: [waiver] });

    expect(result.verdict).toBe("PASS");
    expect(result.reasons).toEqual([]);
    expect(result.appliedWaivers).toEqual([waiver]);
  });

  it("reevaluates a timeout deadline with unchanged evidence fingerprints", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.config.rateLimitTimeoutMinutes = 30;
    reviewer(value).status = "RATE_LIMITED";
    reviewer(value).isFresh = false;
    reviewer(value).rateLimitedAt = "2026-11-11T00:00:00Z";
    const { stateFingerprint: _fingerprint, capturedAt: _capturedAt, ...evidence } = value.snapshot;
    const before = createReviewSnapshot({
      ...evidence,
      capturedAt: "2026-11-11T00:29:59.999Z",
    });
    const atDeadline = createReviewSnapshot({
      ...evidence,
      capturedAt: "2026-11-11T00:30:00Z",
    });
    const after = createReviewSnapshot({
      ...evidence,
      capturedAt: "2026-11-11T00:30:00.001Z",
    });
    const finalSnapshot = { headSha: before.headSha, stateFingerprint: before.stateFingerprint };

    const evaluations = [before, atDeadline, after].map((snapshot) =>
      evaluatePolicy({ ...value, snapshot, finalSnapshot }),
    );

    expect(evaluations.map((evaluation) => evaluation.verdict)).toEqual([
      "PENDING",
      "PASS",
      "PASS",
    ]);
    expect(evaluations.map((evaluation) => evaluation.exemptedReviewerIds)).toEqual([
      [],
      ["reviewer"],
      ["reviewer"],
    ]);
    expect([atDeadline.stateFingerprint, after.stateFingerprint]).toEqual([
      before.stateFingerprint,
      before.stateFingerprint,
    ]);
    expect(
      [before, atDeadline, after].map((snapshot) => snapshot.reviewers.reviewer?.status),
    ).toEqual(["RATE_LIMITED", "RATE_LIMITED", "RATE_LIMITED"]);
    expect(
      evaluatePolicy({
        ...value,
        snapshot: atDeadline,
        finalSnapshot: { ...finalSnapshot, stateFingerprint: "changed-evidence" },
      }).verdict,
    ).toBe("STALE");
  });
  it("passes reconciled evidence without claiming approval eligibility", () => {
    expect(evaluatePolicy(input())).toMatchObject({
      verdict: "PASS",
      reasons: [],
      approvalEligibility: "undetermined",
    });
  });
  it.each(["queued", "in_progress"] as const)("waits for %s CI", (status) => {
    const value = input();
    check(value).status = status;
    expect(evaluatePolicy(value).verdict).toBe("PENDING");
  });
  it.each(["failure", "neutral", "skipped", "cancelled", "timed_out", "action_required"] as const)(
    "fails CI conclusion %s",
    (conclusion) => {
      const value = input();
      check(value).conclusion = conclusion;
      expect(evaluatePolicy(value).verdict).toBe("FAIL");
    },
  );
  it.each(["PENDING", "RATE_LIMITED", "SKIPPED", "EXEMPT"] as const)(
    "waits for %s required reviewer",
    (status) => {
      const value = input();
      reviewer(value).status = status;
      expect(evaluatePolicy(value).verdict).toBe("PENDING");
    },
  );
  it("waits for a missing required reviewer", () => {
    const value = input();
    value.snapshot.reviewers = {};
    expect(evaluatePolicy(value).verdict).toBe("PENDING");
  });
  it("fails unresolved threads without normalized finding coverage", () => {
    const value = input();
    value.snapshot.unresolvedThreadCount = 1;
    expect(evaluatePolicy(value).verdict).toBe("FAIL");
  });
  it("fails active review decisions even when the reviewer is stale", () => {
    const value = input();
    reviewer(value).verdict = "CHANGES_REQUESTED";
    reviewer(value).evaluatedCommitSha = "old";
    expect(evaluatePolicy(value).verdict).toBe("FAIL");
  });
  it("fails an aggregate active blocking decision", () => {
    const value = input();
    value.snapshot.blockingDecisionCount = 1;
    expect(evaluatePolicy(value).verdict).toBe("FAIL");
  });
  it.each(["sha", "freshness", "status"])("waits for stale reviewer evidence from %s", (field) => {
    const value = input();
    if (field === "sha") reviewer(value).evaluatedCommitSha = "old";
    if (field === "freshness") reviewer(value).isFresh = false;
    if (field === "status") reviewer(value).status = "STALE";
    expect(evaluatePolicy(value).verdict).toBe("PENDING");
  });
  it.each(["headSha", "stateFingerprint"] as const)("aborts on changed %s", (field) => {
    const value = input();
    value.finalSnapshot[field] = "changed";
    expect(evaluatePolicy(value).verdict).toBe("STALE");
  });
  it("returns ERROR for execution anomalies", () => {
    const value = input();
    value.executionErrors = ["collection timed out"];
    expect(evaluatePolicy(value)).toMatchObject({
      verdict: "ERROR",
      reasons: [expect.objectContaining({ condition: 7, subject: "collection timed out" })],
    });
  });
  it("enforces caller-evaluated repository constraints", () => {
    const value = input();
    value.repositoryRules = [{ id: "ticket", satisfied: false }];
    expect(evaluatePolicy(value)).toMatchObject({
      verdict: "FAIL",
      reasons: [expect.objectContaining({ condition: 8, subject: "ticket" })],
    });
  });
});

describe("policy edge cases", () => {
  it("waits for missing or old CI evidence", () => {
    const value = input();
    check(value).commitSha = "old";
    expect(evaluatePolicy(value).verdict).toBe("PENDING");
    value.snapshot.checkRuns = {};
    expect(evaluatePolicy(value).verdict).toBe("PENDING");
  });
  it.each(["neutral", "skipped"] as const)(
    "allows explicitly permitted %s conclusions",
    (conclusion) => {
      const value = input();
      check(value).conclusion = conclusion;
      value.permittedCheckConclusions = { test: [conclusion] };
      expect(evaluatePolicy(value).verdict).toBe("PASS");
    },
  );
  it("treats malformed completed CI and failed review execution as errors", () => {
    const value = input();
    check(value).conclusion = null;
    expect(evaluatePolicy(value).verdict).toBe("ERROR");
    check(value).conclusion = "success";
    reviewer(value).status = "FAILED";
    expect(evaluatePolicy(value).verdict).toBe("ERROR");
  });
  it.each(["BLOCKER", "HIGH", "MEDIUM", "LOW"] as const)(
    "enforces unresolved %s findings",
    (severity) => {
      const value = input();
      value.snapshot.unresolvedThreadCount = 1;
      value.unresolvedThreadIds = ["thread"];
      reviewer(value).findings = [
        {
          id: "finding",
          reviewerId: "reviewer",
          threadId: "thread",
          title: "Concern",
          description: "Concern",
          severity,
          isBlocking: false,
          isResolved: false,
        },
      ];
      expect(evaluatePolicy(value).verdict).toBe("FAIL");
      value.config.allowAdvisoryExemptions = true;
      expect(evaluatePolicy(value).verdict).toBe(severity === "LOW" ? "PASS" : "FAIL");
      value.blockingSeverityThreshold = "LOW";
      expect(evaluatePolicy(value).verdict).toBe("FAIL");
      for (const finding of reviewer(value).findings) finding.isResolved = true;
      value.snapshot.unresolvedThreadCount = 0;
      value.unresolvedThreadIds = [];
      expect(evaluatePolicy(value).verdict).toBe("PASS");
    },
  );
  it("does not exempt an explicitly blocking advisory finding", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    reviewer(value).findings = [
      {
        id: "finding",
        reviewerId: "reviewer",
        title: "Concern",
        description: "Concern",
        severity: "LOW",
        isBlocking: true,
        isResolved: false,
      },
    ];
    expect(evaluatePolicy(value).verdict).toBe("FAIL");
  });
  it("does not count duplicate advisory findings as coverage of unknown threads", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.snapshot.unresolvedThreadCount = 2;
    const finding = {
      id: "one",
      reviewerId: "reviewer",
      threadId: "same",
      title: "Tip",
      description: "Tip",
      severity: "LOW" as const,
      isBlocking: false,
      isResolved: false,
    };
    reviewer(value).findings = [finding, { ...finding, id: "two" }];
    expect(evaluatePolicy(value).verdict).toBe("FAIL");
  });
  it("uses ERROR then STALE then FAIL then PENDING precedence and retains all reasons", () => {
    const value = input();
    value.snapshot.reviewers = {};
    value.snapshot.blockingDecisionCount = 1;
    expect(evaluatePolicy(value).verdict).toBe("FAIL");
    value.finalSnapshot.headSha = "new";
    expect(evaluatePolicy(value).verdict).toBe("STALE");
    value.executionErrors = ["timeout"];
    const result = evaluatePolicy(value);
    expect(result.verdict).toBe("ERROR");
    expect(result.reasons.map((reason) => reason.condition)).toEqual([2, 4, 6, 7]);
  });
  it("is deterministic and does not mutate its input", () => {
    const value = input();
    const before = structuredClone(value);
    expect(evaluatePolicy(value)).toEqual(evaluatePolicy(value));
    expect(value).toEqual(before);
  });
});

describe("required code evidence", () => {
  it("waits when required code evidence is missing", () => {
    const value = input();
    delete value.codeEvidenceSatisfied;
    expect(evaluatePolicy(value)).toMatchObject({
      verdict: "PENDING",
      reasons: [expect.objectContaining({ condition: 8, code: "CODE_EVIDENCE_MISSING" })],
    });
  });
  it("fails when required code evidence is unsatisfied", () => {
    const value = input();
    value.codeEvidenceSatisfied = false;
    expect(evaluatePolicy(value).verdict).toBe("FAIL");
  });
  it("permits absent code evidence only when protected policy disables the requirement", () => {
    const value = input();
    delete value.codeEvidenceSatisfied;
    value.config.verification.requireCodeEvidence = false;
    expect(evaluatePolicy(value).verdict).toBe("PASS");
  });
  it("supports explicit MEDIUM exemption without exempting HIGH or BLOCKER", () => {
    const value = input();
    value.blockingSeverityThreshold = "HIGH";
    value.config.allowAdvisoryExemptions = true;
    reviewer(value).findings = [
      {
        id: "finding",
        reviewerId: "reviewer",
        title: "Concern",
        description: "Concern",
        severity: "MEDIUM",
        isBlocking: false,
        isResolved: false,
      },
    ];
    expect(evaluatePolicy(value).verdict).toBe("PASS");
    for (const finding of reviewer(value).findings) finding.severity = "HIGH";
    expect(evaluatePolicy(value).verdict).toBe("FAIL");
    for (const finding of reviewer(value).findings) finding.severity = "BLOCKER";
    expect(evaluatePolicy(value).verdict).toBe("FAIL");
  });
});

it("treats prototype names as ordinary own check and exception keys", () => {
  const value = input();
  value.config.requiredChecks = ["toString"];
  value.snapshot.checkRuns = Object.fromEntries([
    [
      "toString",
      {
        name: "toString",
        status: "completed",
        conclusion: "neutral",
        commitSha: "head",
      },
    ],
  ]);
  value.permittedCheckConclusions = {};
  expect(evaluatePolicy(value).verdict).toBe("FAIL");
});
it("does not satisfy required evidence from inherited records", () => {
  const value = input();
  value.snapshot.checkRuns = Object.create(value.snapshot.checkRuns);
  expect(evaluatePolicy(value).verdict).toBe("PENDING");
  value.snapshot.checkRuns = input().snapshot.checkRuns;
  value.snapshot.reviewers = Object.create(value.snapshot.reviewers);
  expect(evaluatePolicy(value).verdict).toBe("PENDING");
});

it("rejects cancelled CI even when an untyped caller permits it", () => {
  const value = input();
  check(value).conclusion = "cancelled";
  value.permittedCheckConclusions = JSON.parse('{"test":["cancelled"]}');
  expect(evaluatePolicy(value).verdict).toBe("FAIL");
});
it.each([undefined, ["other"], [], ["thread", "thread"]].map((ids) => ({ ids })))(
  "fails closed for absent, unrelated, or inconsistent thread identities: %j",
  ({ ids }) => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.snapshot.unresolvedThreadCount = 1;
    if (ids !== undefined) value.unresolvedThreadIds = ids;
    reviewer(value).findings = [
      {
        id: "finding",
        reviewerId: "reviewer",
        threadId: "thread",
        title: "Tip",
        description: "Tip",
        severity: "LOW",
        isBlocking: false,
        isResolved: false,
      },
    ];
    expect(evaluatePolicy(value).verdict).toBe("FAIL");
  },
);

describe("rate-limit timeout exemptions", () => {
  it("ages tool-produced Copilot evidence on an unchanged head and resets after a new head", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.config.requiredReviewers = ["copilot"];
    value.snapshot.capturedAt = "2026-11-11T03:00:00Z";
    const review = {
      id: 1,
      reviewerLogin: "copilot-pull-request-reviewer[bot]",
      state: "COMMENTED",
      commitSha: "head",
      submittedAt: "2026-11-11T00:00:00Z",
      body: "Copilot was unable to review this pull request because the user who requested the review has insufficient remaining quota.",
      bodyDigest: "quota",
    };
    const normalize = () =>
      normalizeCopilotReviewer({
        headSha: value.snapshot.headSha,
        checkRuns: [],
        reviewThreads: [],
        reviews: [review],
        conversationComments: [],
      });
    value.snapshot.reviewers = { copilot: normalize() };
    expect(evaluatePolicy(value)).toMatchObject({
      verdict: "PASS",
      exemptedReviewerIds: ["copilot"],
    });

    value.snapshot.headSha = "new-head";
    value.finalSnapshot.headSha = "new-head";
    check(value).commitSha = "new-head";
    value.snapshot.reviewers = { copilot: normalize() };
    expect(value.snapshot.reviewers.copilot).toMatchObject({
      status: "STALE",
      evaluatedCommitSha: "head",
    });
    expect(value.snapshot.reviewers.copilot?.rateLimitedAt).toBeUndefined();
    expect(evaluatePolicy(value)).toMatchObject({ verdict: "PENDING", exemptedReviewerIds: [] });

    review.commitSha = "new-head";
    review.submittedAt = "2026-11-11T03:00:00Z";
    value.snapshot.reviewers = { copilot: normalize() };
    expect(value.snapshot.reviewers.copilot).toMatchObject({
      status: "RATE_LIMITED",
      isFresh: true,
      rateLimitedAt: review.submittedAt,
    });
    expect(evaluatePolicy(value)).toMatchObject({ verdict: "PENDING", exemptedReviewerIds: [] });
    value.snapshot.capturedAt = "2026-11-11T03:30:00Z";
    expect(evaluatePolicy(value)).toMatchObject({
      verdict: "PASS",
      exemptedReviewerIds: ["copilot"],
    });
  });

  it("reports only eligible required IDs in sorted deduplicated order with either freshness flag", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.config.requiredReviewers = ["z", "a", "waiting", "z"];
    value.snapshot.capturedAt = "2026-11-11T03:00:00Z";
    const eligible = {
      ...reviewer(value),
      status: "RATE_LIMITED" as const,
      verdict: "COMMENTED" as const,
      rateLimitedAt: "2026-11-11T00:00:00Z",
    };
    value.snapshot.reviewers = {
      z: { ...eligible, reviewerId: "z", isFresh: false },
      a: { ...eligible, reviewerId: "a", isFresh: true },
      waiting: { ...eligible, reviewerId: "waiting", rateLimitedAt: "2026-11-11T02:59:00Z" },
      optional: { ...eligible, reviewerId: "optional" },
    };
    expect(evaluatePolicy(value)).toMatchObject({
      verdict: "PENDING",
      exemptedReviewerIds: ["a", "z"],
    });
  });

  it("fails closed for an invalid capture time", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.snapshot.capturedAt = "invalid";
    reviewer(value).status = "RATE_LIMITED";
    reviewer(value).rateLimitedAt = "2026-11-11T00:00:00Z";
    expect(evaluatePolicy(value)).toMatchObject({ verdict: "PENDING", exemptedReviewerIds: [] });
  });

  it("exempts RATE_LIMITED reviewer when allowAdvisoryExemptions is true and timeout has elapsed", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.config.rateLimitTimeoutMinutes = 30;
    value.snapshot.capturedAt = "2026-11-11T00:30:00.000Z";
    reviewer(value).status = "RATE_LIMITED";
    reviewer(value).rateLimitedAt = "2026-11-11T00:00:00.000Z";
    reviewer(value).isFresh = false;
    reviewer(value).verdict = "NONE";

    expect(evaluatePolicy(value)).toMatchObject({
      verdict: "PASS",
      reasons: [],
      exemptedReviewerIds: ["reviewer"],
    });
  });

  it("keeps comment-only RATE_LIMITED reviewer without head provenance pending after timeout", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.config.rateLimitTimeoutMinutes = 15;
    value.snapshot.capturedAt = "2026-11-11T00:20:00Z";
    reviewer(value).status = "RATE_LIMITED";
    reviewer(value).evaluatedCommitSha = null;
    reviewer(value).isFresh = false;
    reviewer(value).verdict = "NONE";
    reviewer(value).rateLimitedAt = "2026-11-11T00:00:00Z";

    expect(evaluatePolicy(value)).toMatchObject({
      verdict: "PENDING",
      exemptedReviewerIds: [],
    });
  });

  it("stays PENDING just before rateLimitTimeoutMinutes elapses", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.config.rateLimitTimeoutMinutes = 30;
    value.snapshot.capturedAt = "2026-11-11T00:29:59.999Z";
    reviewer(value).status = "RATE_LIMITED";
    reviewer(value).rateLimitedAt = "2026-11-11T00:00:00.000Z";
    reviewer(value).isFresh = false;

    const result = evaluatePolicy(value);
    expect(result.verdict).toBe("PENDING");
    expect(result.reasons).toContainEqual({
      condition: 2,
      outcome: "PENDING",
      code: "REVIEWER_INCOMPLETE",
      subject: "reviewer",
    });
  });

  it("stays PENDING when allowAdvisoryExemptions is false even after timeout", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = false;
    value.config.rateLimitTimeoutMinutes = 30;
    value.snapshot.capturedAt = "2026-11-11T02:00:00Z";
    reviewer(value).status = "RATE_LIMITED";
    reviewer(value).rateLimitedAt = "2026-11-11T00:00:00Z";

    expect(evaluatePolicy(value)).toMatchObject({
      verdict: "PENDING",
      reasons: [
        {
          condition: 2,
          outcome: "PENDING",
          code: "REVIEWER_INCOMPLETE",
          subject: "reviewer",
        },
      ],
    });
  });

  it.each([undefined, "not-a-timestamp", "2026-11-11T01:00:00Z"])(
    "stays PENDING for absent, invalid, or future rateLimitedAt (%j)",
    (rateLimitedAt) => {
      const value = input();
      value.config.allowAdvisoryExemptions = true;
      value.config.rateLimitTimeoutMinutes = 30;
      value.snapshot.capturedAt = "2026-11-11T00:45:00Z";
      reviewer(value).status = "RATE_LIMITED";
      if (rateLimitedAt !== undefined) {
        reviewer(value).rateLimitedAt = rateLimitedAt;
      }

      expect(evaluatePolicy(value)).toMatchObject({
        verdict: "PENDING",
        reasons: [
          {
            condition: 2,
            outcome: "PENDING",
            code: "REVIEWER_INCOMPLETE",
            subject: "reviewer",
          },
        ],
      });
    },
  );

  it("stays PENDING when RATE_LIMITED reviewer evaluated an older commit SHA", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.config.rateLimitTimeoutMinutes = 30;
    value.snapshot.capturedAt = "2026-11-11T01:00:00Z";
    reviewer(value).status = "RATE_LIMITED";
    reviewer(value).evaluatedCommitSha = "older-commit";
    reviewer(value).isFresh = false;
    reviewer(value).rateLimitedAt = "2026-11-11T00:00:00Z";

    const result = evaluatePolicy(value);
    expect(result.verdict).toBe("PENDING");
    expect(result.reasons.map((reason) => reason.code)).toEqual([
      "REVIEWER_INCOMPLETE",
      "REVIEWER_STALE",
    ]);
  });

  it.each([0, -10, Number.NaN])(
    "fails closed when rateLimitTimeoutMinutes is invalid (%s)",
    (timeout) => {
      const value = input();
      value.config.allowAdvisoryExemptions = true;
      value.config.rateLimitTimeoutMinutes = timeout;
      value.snapshot.capturedAt = "2026-11-11T01:00:00Z";
      reviewer(value).status = "RATE_LIMITED";
      reviewer(value).rateLimitedAt = "2026-11-11T00:00:00Z";

      expect(evaluatePolicy(value).verdict).toBe("PENDING");
    },
  );

  it.each(["finding", "decision"] as const)("preserves an independent blocking %s", (blocker) => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.snapshot.capturedAt = "2026-11-11T01:00:00Z";
    reviewer(value).status = "RATE_LIMITED";
    reviewer(value).rateLimitedAt = "2026-11-11T00:00:00Z";
    reviewer(value).verdict = blocker === "decision" ? "CHANGES_REQUESTED" : "NONE";
    reviewer(value).findings = [
      {
        id: "blocking",
        reviewerId: "reviewer",
        title: "Issue",
        description: "Issue",
        severity: "HIGH",
        isBlocking: true,
        isResolved: blocker === "decision",
      },
    ];
    const result = evaluatePolicy(value);
    expect(result.verdict).toBe("FAIL");
    expect(result.exemptedReviewerIds).toEqual([]);
    expect(result.reasons.map((reason) => reason.code)).toContain(
      blocker === "decision" ? "CHANGES_REQUESTED" : "UNRESOLVED_FINDING",
    );
  });

  it("never waives unresolved blocking findings or CHANGES_REQUESTED on exempted RATE_LIMITED reviewer", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.config.rateLimitTimeoutMinutes = 30;
    value.snapshot.capturedAt = "2026-11-11T01:00:00Z";
    value.snapshot.unresolvedThreadCount = 1;
    value.unresolvedThreadIds = ["thread-1"];
    reviewer(value).status = "RATE_LIMITED";
    reviewer(value).isFresh = false;
    reviewer(value).verdict = "CHANGES_REQUESTED";
    reviewer(value).rateLimitedAt = "2026-11-11T00:00:00Z";
    reviewer(value).findings = [
      {
        id: "finding-1",
        reviewerId: "reviewer",
        threadId: "thread-1",
        title: "Security issue",
        description: "Security issue",
        severity: "HIGH",
        isBlocking: true,
        isResolved: false,
      },
    ];

    const result = evaluatePolicy(value);
    expect(result.verdict).toBe("FAIL");
    expect(result.exemptedReviewerIds).toEqual([]);
    expect(result.reasons).toEqual([
      {
        condition: 2,
        outcome: "PENDING",
        code: "REVIEWER_INCOMPLETE",
        subject: "reviewer",
      },
      {
        condition: 3,
        outcome: "FAIL",
        code: "UNRESOLVED_FINDING",
        subject: "finding-1",
      },
      {
        condition: 4,
        outcome: "FAIL",
        code: "CHANGES_REQUESTED",
        subject: "reviewer",
      },
      {
        condition: 5,
        outcome: "PENDING",
        code: "REVIEWER_STALE",
        subject: "reviewer",
      },
    ]);
  });

  it("exempts RATE_LIMITED reviewer when only non-blocking resolved/advisory findings exist", () => {
    const value = input();
    value.config.allowAdvisoryExemptions = true;
    value.config.rateLimitTimeoutMinutes = 30;
    value.snapshot.capturedAt = "2026-11-11T00:35:00Z";
    reviewer(value).status = "RATE_LIMITED";
    reviewer(value).isFresh = false;
    reviewer(value).verdict = "NONE";
    reviewer(value).rateLimitedAt = "2026-11-11T00:00:00Z";
    reviewer(value).findings = [
      {
        id: "finding-advisory",
        reviewerId: "reviewer",
        threadId: "thread-advisory",
        title: "Minor note",
        description: "Minor note",
        severity: "ADVISORY",
        isBlocking: false,
        isResolved: false,
      },
    ];

    const result = evaluatePolicy(value);
    expect(result.verdict).toBe("PASS");
    expect(result.exemptedReviewerIds).toEqual(["reviewer"]);
    expect(result.reasons).toEqual([]);
  });

  it("canonicalizes 40-char hex SHAs case-insensitively across checks, reviewers, and final snapshot", () => {
    const upperSha = "A".repeat(40);
    const lowerSha = "a".repeat(40);
    const value = input();
    value.snapshot.headSha = upperSha;
    check(value).commitSha = lowerSha;
    reviewer(value).evaluatedCommitSha = lowerSha;
    value.finalSnapshot.headSha = lowerSha;

    const result = evaluatePolicy(value);

    expect(result.verdict).toBe("PASS");
    expect(result.reasons).toEqual([]);
  });

  it("waives reviewer completion, freshness, CHANGES_REQUESTED, and non-thread findings on matching SHA", () => {
    const sha = "a".repeat(40);
    const otherSha = "b".repeat(40);
    const value = input();
    value.snapshot.headSha = sha;
    check(value).commitSha = sha;
    value.finalSnapshot.headSha = sha;
    reviewer(value).status = "RATE_LIMITED";
    reviewer(value).isFresh = false;
    reviewer(value).evaluatedCommitSha = otherSha;
    reviewer(value).verdict = "CHANGES_REQUESTED";
    reviewer(value).findings = [
      {
        id: "f-high",
        reviewerId: "reviewer",
        title: "Sticky finding",
        description: "Sticky description",
        severity: "HIGH",
        isBlocking: true,
        isResolved: false,
      },
    ];

    const waiver: MaintainerWaiver = {
      targetType: "reviewer",
      targetId: "reviewer",
      headSha: sha.toUpperCase(),
      actor: "gordonpn",
      authorAssociation: "OWNER",
      reason: "Confirmed false positive",
      commentId: 901,
      createdAt: "2026-12-01T12:00:00Z",
    };

    const waived = evaluatePolicy({ ...value, waivers: [waiver] });
    expect(waived.verdict).toBe("PASS");
    expect(waived.reasons).toEqual([]);
    expect(waived.appliedWaivers).toEqual([waiver]);

    const staleWaiver = evaluatePolicy({
      ...value,
      waivers: [{ ...waiver, headSha: otherSha }],
    });
    expect(staleWaiver.verdict).toBe("FAIL");
    expect(staleWaiver.appliedWaivers).toEqual([]);
  });

  it("sorts applied waivers by target type and then target id", () => {
    const sha = "d".repeat(40);
    const value = input();
    value.snapshot.headSha = sha;
    check(value).commitSha = sha;
    reviewer(value).status = "STALE";
    reviewer(value).evaluatedCommitSha = sha;
    value.finalSnapshot.headSha = sha;
    reviewer(value).findings = [
      {
        id: "f-b",
        reviewerId: "reviewer",
        title: "B",
        description: "B",
        severity: "HIGH",
        isBlocking: true,
        isResolved: false,
      },
      {
        id: "f-a",
        reviewerId: "reviewer",
        title: "A",
        description: "A",
        severity: "HIGH",
        isBlocking: true,
        isResolved: false,
      },
    ];
    const reviewerWaiver: MaintainerWaiver = {
      targetType: "reviewer",
      targetId: "reviewer",
      headSha: sha,
      actor: "gordonpn",
      authorAssociation: "OWNER",
      reason: "Reviewer unavailable",
      commentId: 1,
      createdAt: "2026-12-01T12:00:00Z",
    };
    const findingA: MaintainerWaiver = {
      ...reviewerWaiver,
      targetType: "finding",
      targetId: "f-a",
      commentId: 2,
      reason: "Finding A",
    };
    const findingB: MaintainerWaiver = {
      ...reviewerWaiver,
      targetType: "finding",
      targetId: "f-b",
      commentId: 3,
      reason: "Finding B",
    };

    const result = evaluatePolicy({
      ...value,
      waivers: [reviewerWaiver, findingB, findingA],
    });

    expect(result.verdict).toBe("PASS");
    expect(
      result.appliedWaivers.map((waiver) => `${waiver.targetType}:${waiver.targetId}`),
    ).toEqual(["finding:f-a", "finding:f-b", "reviewer:reviewer"]);
  });

  it("scopes finding waivers strictly to the named non-thread finding without clearing reviewer decisions or open threads", () => {
    const sha = "c".repeat(40);
    const value = input();
    value.snapshot.headSha = sha;
    check(value).commitSha = sha;
    reviewer(value).evaluatedCommitSha = sha;
    value.finalSnapshot.headSha = sha;
    reviewer(value).findings = [
      {
        id: "f-one",
        reviewerId: "reviewer",
        title: "First finding",
        description: "First",
        severity: "HIGH",
        isBlocking: true,
        isResolved: false,
      },
      {
        id: "f-two",
        reviewerId: "reviewer",
        title: "Second finding",
        description: "Second",
        severity: "MEDIUM",
        isBlocking: true,
        isResolved: false,
      },
    ];

    const findingWaiver: MaintainerWaiver = {
      targetType: "finding",
      targetId: "f-one",
      headSha: sha,
      actor: "maintainer",
      authorAssociation: "COLLABORATOR",
      reason: "Expected behavior",
      commentId: 902,
      createdAt: "2026-12-01T12:00:00Z",
    };

    const partial = evaluatePolicy({ ...value, waivers: [findingWaiver] });
    expect(partial.verdict).toBe("FAIL");
    expect(partial.reasons.map((r) => r.subject)).toEqual(["f-two"]);
    expect(partial.appliedWaivers).toEqual([findingWaiver]);

    // Open GitHub review threads remain blocking even when targeted by finding or reviewer waiver.
    value.snapshot.unresolvedThreadCount = 1;
    reviewer(value).findings = [
      {
        id: "thread-finding",
        reviewerId: "reviewer",
        threadId: "thread-1",
        title: "Thread finding",
        description: "Open thread",
        severity: "HIGH",
        isBlocking: true,
        isResolved: false,
      },
    ];
    const openThreadResult = evaluatePolicy({
      ...value,
      unresolvedThreadIds: ["thread-1"],
      waivers: [
        { ...findingWaiver, targetId: "thread-finding" },
        { ...findingWaiver, targetType: "reviewer", targetId: "reviewer" },
      ],
    });
    expect(openThreadResult.verdict).toBe("FAIL");
    expect(openThreadResult.reasons.map((r) => r.code)).toContain("UNRESOLVED_FINDING");
    expect(openThreadResult.reasons.map((r) => r.code)).not.toContain(
      "UNCLASSIFIED_UNRESOLVED_THREADS",
    );
    expect(openThreadResult.appliedWaivers).toEqual([]);
  });

  it("disambiguates duplicate finding IDs using qualified reviewer/finding targets", () => {
    const sha = "c".repeat(40);
    const value = input();
    value.snapshot.headSha = sha;
    check(value).commitSha = sha;
    reviewer(value).evaluatedCommitSha = sha;
    reviewer(value).findings = [
      {
        id: "shared-id",
        reviewerId: "reviewer",
        title: "First shared finding",
        description: "First",
        severity: "HIGH",
        isBlocking: true,
        isResolved: false,
      },
    ];
    value.snapshot.reviewers["other-reviewer"] = {
      reviewerId: "other-reviewer",
      reviewerName: "Other Reviewer",
      status: "COMPLETED",
      evaluatedCommitSha: sha,
      isFresh: true,
      verdict: "COMMENTED",
      findings: [
        {
          id: "shared-id",
          reviewerId: "other-reviewer",
          title: "Second shared finding",
          description: "Second",
          severity: "HIGH",
          isBlocking: true,
          isResolved: false,
        },
      ],
      checkRunConclusion: "success",
    };
    value.finalSnapshot.headSha = sha;

    const unqualified = evaluatePolicy({
      ...value,
      waivers: [
        {
          targetType: "finding",
          targetId: "shared-id",
          headSha: sha,
          actor: "gordonpn",
          authorAssociation: "OWNER",
          reason: "Ambiguous target",
          commentId: 910,
          createdAt: "2026-12-01T12:00:00Z",
        },
      ],
    });
    expect(unqualified.verdict).toBe("FAIL");
    expect(unqualified.reasons).toHaveLength(2);
    expect(unqualified.appliedWaivers).toEqual([]);

    const qualified = evaluatePolicy({
      ...value,
      waivers: [
        {
          targetType: "finding",
          targetId: "other-reviewer/shared-id",
          headSha: sha,
          actor: "gordonpn",
          authorAssociation: "OWNER",
          reason: "Scoped to other-reviewer",
          commentId: 911,
          createdAt: "2026-12-01T12:00:00Z",
        },
      ],
    });
    expect(qualified.verdict).toBe("FAIL");
    expect(qualified.reasons.map((r) => r.subject)).toEqual(["shared-id"]);
    expect(qualified.appliedWaivers.map((w) => w.targetId)).toEqual(["other-reviewer/shared-id"]);
  });

  it("does not waive a raw finding ID that equals another reviewer's qualified target", () => {
    const sha = "e".repeat(40);
    const value = input();
    value.snapshot.headSha = sha;
    check(value).commitSha = sha;
    reviewer(value).evaluatedCommitSha = sha;
    reviewer(value).findings = [
      {
        id: "f",
        reviewerId: "reviewer",
        title: "Qualified target",
        description: "Scoped finding",
        severity: "HIGH",
        isBlocking: true,
        isResolved: false,
      },
    ];
    value.snapshot.reviewers.r1 = {
      reviewerId: "r1",
      reviewerName: "R1",
      status: "COMPLETED",
      evaluatedCommitSha: sha,
      isFresh: true,
      verdict: "COMMENTED",
      findings: [
        {
          id: "reviewer/f",
          reviewerId: "r1",
          title: "Raw slash id",
          description: "Different finding",
          severity: "HIGH",
          isBlocking: true,
          isResolved: false,
        },
      ],
      checkRunConclusion: "success",
    };
    value.finalSnapshot.headSha = sha;

    const result = evaluatePolicy({
      ...value,
      waivers: [
        {
          targetType: "finding",
          targetId: "reviewer/f",
          headSha: sha,
          actor: "gordonpn",
          authorAssociation: "OWNER",
          reason: "Scoped to reviewer finding f",
          commentId: 912,
          createdAt: "2026-12-01T12:00:00Z",
        },
      ],
    });

    expect(result.verdict).toBe("FAIL");
    expect(result.reasons.map((reason) => reason.subject)).toEqual(["reviewer/f"]);
    expect(result.appliedWaivers.map((waiver) => waiver.targetId)).toEqual(["reviewer/f"]);
  });

  it("never waives CI failures, FAILED reviewers, native blocking decisions, STALE snapshots, ERROR execution, or repo rules", () => {
    const sha = "d".repeat(40);
    const reviewerWaiver: MaintainerWaiver = {
      targetType: "reviewer",
      targetId: "reviewer",
      headSha: sha,
      actor: "gordonpn",
      authorAssociation: "OWNER",
      reason: "Attempting broad waiver",
      commentId: 903,
      createdAt: "2026-12-01T12:00:00Z",
    };
    const invalidActorWaiver: MaintainerWaiver = {
      ...reviewerWaiver,
      actor: "sneaky[bot]",
    };

    const failedCi = input();
    failedCi.snapshot.headSha = sha;
    check(failedCi).commitSha = sha;
    check(failedCi).conclusion = "failure";
    reviewer(failedCi).evaluatedCommitSha = sha;
    failedCi.finalSnapshot.headSha = sha;
    expect(evaluatePolicy({ ...failedCi, waivers: [reviewerWaiver] }).verdict).toBe("FAIL");

    const failedReviewer = input();
    failedReviewer.snapshot.headSha = sha;
    check(failedReviewer).commitSha = sha;
    reviewer(failedReviewer).evaluatedCommitSha = sha;
    reviewer(failedReviewer).status = "FAILED";
    failedReviewer.finalSnapshot.headSha = sha;
    const failedRevEval = evaluatePolicy({ ...failedReviewer, waivers: [reviewerWaiver] });
    expect(failedRevEval.verdict).toBe("ERROR");
    expect(failedRevEval.reasons.map((r) => r.code)).toContain("REVIEWER_EXECUTION_FAILED");
    expect(failedRevEval.appliedWaivers).toEqual([]);

    const nativeBlocking = input();
    nativeBlocking.snapshot.headSha = sha;
    check(nativeBlocking).commitSha = sha;
    reviewer(nativeBlocking).evaluatedCommitSha = sha;
    reviewer(nativeBlocking).verdict = "CHANGES_REQUESTED";
    nativeBlocking.snapshot.blockingDecisionCount = 1;
    nativeBlocking.finalSnapshot.headSha = sha;
    const nativeBlockingEval = evaluatePolicy({ ...nativeBlocking, waivers: [reviewerWaiver] });
    expect(nativeBlockingEval.verdict).toBe("FAIL");
    expect(nativeBlockingEval.reasons.map((r) => r.code)).toEqual(["ACTIVE_BLOCKING_DECISIONS"]);

    const stale = input();
    stale.snapshot.headSha = sha;
    check(stale).commitSha = sha;
    reviewer(stale).evaluatedCommitSha = sha;
    stale.finalSnapshot = { headSha: sha, stateFingerprint: "mutated" };
    expect(evaluatePolicy({ ...stale, waivers: [reviewerWaiver] }).verdict).toBe("STALE");

    const errored = input();
    errored.snapshot.headSha = sha;
    check(errored).commitSha = sha;
    reviewer(errored).evaluatedCommitSha = sha;
    errored.finalSnapshot.headSha = sha;
    errored.executionErrors = ["boom"];
    expect(evaluatePolicy({ ...errored, waivers: [reviewerWaiver] }).verdict).toBe("ERROR");

    const failedRule = input();
    failedRule.snapshot.headSha = sha;
    check(failedRule).commitSha = sha;
    reviewer(failedRule).evaluatedCommitSha = sha;
    failedRule.finalSnapshot.headSha = sha;
    failedRule.repositoryRules = [{ id: "issue-links", satisfied: false }];
    expect(evaluatePolicy({ ...failedRule, waivers: [reviewerWaiver] }).verdict).toBe("FAIL");

    const rejectedBotWaiver = input();
    rejectedBotWaiver.snapshot.headSha = sha;
    check(rejectedBotWaiver).commitSha = sha;
    reviewer(rejectedBotWaiver).evaluatedCommitSha = sha;
    reviewer(rejectedBotWaiver).verdict = "CHANGES_REQUESTED";
    rejectedBotWaiver.finalSnapshot.headSha = sha;
    const botEval = evaluatePolicy({ ...rejectedBotWaiver, waivers: [invalidActorWaiver] });
    expect(botEval.verdict).toBe("FAIL");
    expect(botEval.appliedWaivers).toEqual([]);
  });

  it("satisfies Conditions 2 and 5 when fallback reviewer group quorum is met without bypassing findings or CHANGES_REQUESTED", () => {
    const sha = "e".repeat(40);
    const makeGroupInput = (minCompleted = 1) => {
      const value = input();
      value.config.requiredReviewers = [];
      value.config.requiredReviewerGroups = [
        { name: "ai-quorum", reviewers: ["coderabbitai", "deepseek-review"], minCompleted },
      ];
      value.snapshot.headSha = sha;
      check(value).commitSha = sha;
      value.snapshot.reviewers = {
        coderabbitai: {
          reviewerId: "coderabbitai",
          reviewerName: "CodeRabbit",
          status: "RATE_LIMITED",
          evaluatedCommitSha: sha,
          isFresh: false,
          verdict: "NONE",
          rateLimitedAt: "2026-11-11T00:00:00Z",
          findings: [],
          checkRunConclusion: "neutral",
        },
        "deepseek-review": {
          reviewerId: "deepseek-review",
          reviewerName: "DeepSeek Review",
          status: "COMPLETED",
          evaluatedCommitSha: sha,
          isFresh: true,
          verdict: "APPROVE",
          findings: [],
          checkRunConclusion: "success",
        },
      };
      value.finalSnapshot.headSha = sha;
      return value;
    };

    // Fallback DeepSeek completes while CodeRabbit is RATE_LIMITED -> quorum 1/1 passes.
    const satisfied = makeGroupInput(1);
    expect(evaluatePolicy(satisfied)).toMatchObject({
      verdict: "PASS",
      reasons: [],
      exemptedReviewerIds: [],
    });

    // minCompleted: 2 stays PENDING with REVIEWER_GROUP_INCOMPLETE when only 1 completed.
    const unmetQuorum = makeGroupInput(2);
    const unmetEval = evaluatePolicy(unmetQuorum);
    expect(unmetEval.verdict).toBe("PENDING");
    expect(unmetEval.reasons).toContainEqual({
      condition: 2,
      outcome: "PENDING",
      code: "REVIEWER_GROUP_INCOMPLETE",
      subject: "ai-quorum",
    });

    // Stale fallback with minCompleted: 2 emits REVIEWER_GROUP_STALE on Condition 5.
    const staleFallback = makeGroupInput(2);
    const rabbit = staleFallback.snapshot.reviewers.coderabbitai;
    if (rabbit) {
      rabbit.status = "COMPLETED";
      rabbit.evaluatedCommitSha = "f".repeat(40);
      rabbit.isFresh = false;
    }
    const staleEval = evaluatePolicy(staleFallback);
    expect(staleEval.verdict).toBe("PENDING");
    expect(staleEval.reasons).toEqual([
      {
        condition: 5,
        outcome: "PENDING",
        code: "REVIEWER_GROUP_STALE",
        subject: "ai-quorum",
      },
    ]);

    // Active CHANGES_REQUESTED on another group member still fails Condition 4 even when fallback passes.
    const conflictingDecision = makeGroupInput(1);
    if (conflictingDecision.snapshot.reviewers.coderabbitai) {
      conflictingDecision.snapshot.reviewers.coderabbitai.verdict = "CHANGES_REQUESTED";
    }
    const decisionEval = evaluatePolicy(conflictingDecision);
    expect(decisionEval.verdict).toBe("FAIL");
    expect(decisionEval.reasons).toContainEqual({
      condition: 4,
      outcome: "FAIL",
      code: "CHANGES_REQUESTED",
      subject: "coderabbitai",
    });

    // Quorum satisfied via rate-limit exemption when no fallback completed.
    const exemptedGroup = makeGroupInput(1);
    exemptedGroup.config.allowAdvisoryExemptions = true;
    exemptedGroup.config.rateLimitTimeoutMinutes = 30;
    exemptedGroup.snapshot.capturedAt = "2026-11-11T00:35:00Z";
    if (exemptedGroup.snapshot.reviewers.coderabbitai) {
      exemptedGroup.snapshot.reviewers.coderabbitai.rateLimitedAt = "2026-11-11T00:00:00Z";
    }
    if (exemptedGroup.snapshot.reviewers["deepseek-review"]) {
      exemptedGroup.snapshot.reviewers["deepseek-review"].status = "PENDING";
      exemptedGroup.snapshot.reviewers["deepseek-review"].isFresh = false;
      exemptedGroup.snapshot.reviewers["deepseek-review"].verdict = "NONE";
    }
    expect(evaluatePolicy(exemptedGroup)).toMatchObject({
      verdict: "PASS",
      exemptedReviewerIds: ["coderabbitai"],
    });

    // Recoverable failure (1 FAILED out of 2 for minCompleted: 1) waits PENDING, not ERROR.
    const recoverable = makeGroupInput(1);
    if (recoverable.snapshot.reviewers.coderabbitai) {
      recoverable.snapshot.reviewers.coderabbitai.status = "FAILED";
    }
    if (recoverable.snapshot.reviewers["deepseek-review"]) {
      recoverable.snapshot.reviewers["deepseek-review"].status = "PENDING";
      recoverable.snapshot.reviewers["deepseek-review"].isFresh = false;
      recoverable.snapshot.reviewers["deepseek-review"].verdict = "NONE";
    }
    expect(evaluatePolicy(recoverable)).toMatchObject({
      verdict: "PENDING",
      reasons: [
        {
          condition: 2,
          outcome: "PENDING",
          code: "REVIEWER_GROUP_INCOMPLETE",
          subject: "ai-quorum",
        },
        {
          condition: 5,
          outcome: "PENDING",
          code: "REVIEWER_GROUP_STALE",
          subject: "ai-quorum",
        },
      ],
    });

    // Unrecoverable failures leaving fewer than minCompleted non-FAILED members fail with ERROR.
    const unrecoverable = makeGroupInput(1);
    if (unrecoverable.snapshot.reviewers.coderabbitai) {
      unrecoverable.snapshot.reviewers.coderabbitai.status = "FAILED";
    }
    if (unrecoverable.snapshot.reviewers["deepseek-review"]) {
      unrecoverable.snapshot.reviewers["deepseek-review"].status = "FAILED";
    }
    const errorEval = evaluatePolicy(unrecoverable);
    expect(errorEval.verdict).toBe("ERROR");
    expect(errorEval.reasons.map((r) => [r.code, r.subject])).toEqual([
      ["REVIEWER_EXECUTION_FAILED", "coderabbitai"],
      ["REVIEWER_EXECUTION_FAILED", "deepseek-review"],
    ]);
  });

  it("short-circuits long-window rate limits earlier than burst rate limits when configured", () => {
    const immediate = input();
    immediate.config.allowAdvisoryExemptions = true;
    immediate.config.rateLimitTimeoutMinutes = 30;
    immediate.config.longWindowRateLimitTimeoutMinutes = 0;
    immediate.snapshot.capturedAt = "2026-11-11T00:00:00Z";
    reviewer(immediate).status = "RATE_LIMITED";
    reviewer(immediate).isFresh = false;
    reviewer(immediate).verdict = "NONE";
    reviewer(immediate).rateLimitedAt = "2026-11-11T00:00:00Z";
    reviewer(immediate).rateLimitWindow = "long_window";

    expect(evaluatePolicy(immediate)).toMatchObject({
      verdict: "PASS",
      exemptedReviewerIds: ["reviewer"],
    });

    // Future rateLimitedAt still fails closed even with immediate long-window timeout = 0.
    const futureLongWindow = input();
    futureLongWindow.config.allowAdvisoryExemptions = true;
    futureLongWindow.config.rateLimitTimeoutMinutes = 30;
    futureLongWindow.config.longWindowRateLimitTimeoutMinutes = 0;
    futureLongWindow.snapshot.capturedAt = "2026-11-11T00:00:00Z";
    reviewer(futureLongWindow).status = "RATE_LIMITED";
    reviewer(futureLongWindow).isFresh = false;
    reviewer(futureLongWindow).verdict = "NONE";
    reviewer(futureLongWindow).rateLimitedAt = "2026-11-11T00:01:00Z";
    reviewer(futureLongWindow).rateLimitWindow = "long_window";
    expect(evaluatePolicy(futureLongWindow).verdict).toBe("PENDING");

    // Burst window continues waiting for full rateLimitTimeoutMinutes.
    const burst = input();
    burst.config.allowAdvisoryExemptions = true;
    burst.config.rateLimitTimeoutMinutes = 30;
    burst.config.longWindowRateLimitTimeoutMinutes = 0;
    burst.snapshot.capturedAt = "2026-11-11T00:15:00Z";
    reviewer(burst).status = "RATE_LIMITED";
    reviewer(burst).isFresh = false;
    reviewer(burst).verdict = "NONE";
    reviewer(burst).rateLimitedAt = "2026-11-11T00:00:00Z";
    reviewer(burst).rateLimitWindow = "burst";
    expect(evaluatePolicy(burst).verdict).toBe("PENDING");

    // Shorter positive longWindowRateLimitTimeoutMinutes enforces its own boundary.
    const partialWindow = input();
    partialWindow.config.allowAdvisoryExemptions = true;
    partialWindow.config.rateLimitTimeoutMinutes = 30;
    partialWindow.config.longWindowRateLimitTimeoutMinutes = 5;
    reviewer(partialWindow).status = "RATE_LIMITED";
    reviewer(partialWindow).isFresh = false;
    reviewer(partialWindow).verdict = "NONE";
    reviewer(partialWindow).rateLimitedAt = "2026-11-11T00:00:00Z";
    reviewer(partialWindow).rateLimitWindow = "long_window";
    partialWindow.snapshot.capturedAt = "2026-11-11T00:04:59Z";
    expect(evaluatePolicy(partialWindow).verdict).toBe("PENDING");
    partialWindow.snapshot.capturedAt = "2026-11-11T00:05:00Z";
    expect(evaluatePolicy(partialWindow).verdict).toBe("PASS");

    // Active CHANGES_REQUESTED never exempts even under long_window = 0.
    const changesRequested = input();
    changesRequested.config.allowAdvisoryExemptions = true;
    changesRequested.config.rateLimitTimeoutMinutes = 30;
    changesRequested.config.longWindowRateLimitTimeoutMinutes = 0;
    changesRequested.snapshot.capturedAt = "2026-11-11T00:00:00Z";
    reviewer(changesRequested).status = "RATE_LIMITED";
    reviewer(changesRequested).isFresh = false;
    reviewer(changesRequested).verdict = "CHANGES_REQUESTED";
    reviewer(changesRequested).rateLimitedAt = "2026-11-11T00:00:00Z";
    reviewer(changesRequested).rateLimitWindow = "long_window";
    expect(evaluatePolicy(changesRequested).verdict).toBe("FAIL");

    // Fails closed if unvalidated caller config sets negative longWindowRateLimitTimeoutMinutes.
    const negativeTimeout = input();
    negativeTimeout.config.allowAdvisoryExemptions = true;
    negativeTimeout.config.rateLimitTimeoutMinutes = 30;
    negativeTimeout.config.longWindowRateLimitTimeoutMinutes = -1;
    negativeTimeout.snapshot.capturedAt = "2026-11-11T02:00:00Z";
    reviewer(negativeTimeout).status = "RATE_LIMITED";
    reviewer(negativeTimeout).isFresh = false;
    reviewer(negativeTimeout).verdict = "NONE";
    reviewer(negativeTimeout).rateLimitedAt = "2026-11-11T00:00:00Z";
    reviewer(negativeTimeout).rateLimitWindow = "long_window";
    expect(evaluatePolicy(negativeTimeout).verdict).toBe("PENDING");
  });
});
