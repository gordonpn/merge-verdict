import { describe, expect, it } from "vitest";
import type {
  GitHubCheckRun,
  GitHubConversationComment,
  GitHubReviewSubmission,
  GitHubReviewThread,
} from "../../src/collector/github-collector.js";
import { ReviewerExecutionRecordSchema } from "../../src/models/reviewer.js";
import {
  codeRabbitNormalizer,
  normalizeCodeRabbitReviewer,
} from "../../src/normalizers/coderabbit.js";

function makeChangesRequestedReview(commitSha: string): GitHubReviewSubmission {
  return {
    id: 305,
    reviewerLogin: "coderabbitai[bot]",
    state: "CHANGES_REQUESTED",
    commitSha,
    submittedAt: "2026-11-22T20:00:05Z",
    body: "",
    bodyDigest: "d305",
  };
}

describe("normalizeCodeRabbitReviewer", () => {
  const headSha = "0123456789abcdef0123456789abcdef01234567";

  it("exports adapter object matching ReviewerNormalizer interface", () => {
    expect(codeRabbitNormalizer.reviewerId).toBe("coderabbitai");
    expect(codeRabbitNormalizer.reviewerName).toBe("CodeRabbit");
    const result = codeRabbitNormalizer.normalize({ headSha });
    expect(result.status).toBe("PENDING");
  });

  it("returns PENDING when CodeRabbit has not executed", () => {
    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews: [],
      conversationComments: [],
    });

    expect(result.status).toBe("PENDING");
    expect(result.verdict).toBe("NONE");
    expect(result.isFresh).toBe(false);
    expect(result.evaluatedCommitSha).toBeNull();
    expect(result.findings).toEqual([]);
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it.each([
    [null, null, "NONE"],
    ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", null, "NONE"],
    [headSha, null, "CHANGES_REQUESTED"],
    [headSha, "COMMENTED", "CHANGES_REQUESTED"],
    [headSha, "PENDING", "CHANGES_REQUESTED"],
    [headSha, "APPROVED", "NONE"],
    [headSha, "DISMISSED", "NONE"],
  ] as const)(
    "preserves current review evidence for a skipped check (%s, %s)",
    (reviewSha, laterState, verdict) => {
      const checkRuns: GitHubCheckRun[] = [
        {
          id: 2,
          name: "CodeRabbit",
          status: "completed",
          conclusion: "skipped",
          commitSha: headSha,
          detailsUrl: null,
          output: {
            title: "Review paused",
            summary: "Result: Skipped - Review paused",
            text: null,
          },
          startedAt: null,
          completedAt: null,
        },
      ];

      const reviews = reviewSha === null ? [] : [makeChangesRequestedReview(reviewSha)];
      if (laterState !== null) {
        reviews.push({ ...makeChangesRequestedReview(headSha), id: 306, state: laterState });
      }

      const result = normalizeCodeRabbitReviewer({
        headSha,
        checkRuns,
        reviewThreads: [],
        reviews,
        conversationComments: [],
      });

      expect(result.status).toBe("SKIPPED");
      expect(result.isFresh).toBe(true);
      expect(result.verdict).toBe(verdict);
      expect(result.checkRunConclusion).toBe("skipped");
      expect(result.findings).toEqual([]);
      expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
    },
  );

  it("classifies neutral check run with review limit message as RATE_LIMITED", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 1,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "neutral",
        commitSha: headSha,
        detailsUrl: null,
        output: {
          title: "CodeRabbit Review",
          summary:
            "Review limit reached. You've used all free OSS reviews for now. Wait for the free limit to reset to keep reviewing this public repository.",
          text: null,
        },
        startedAt: null,
        completedAt: null,
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews: [],
      conversationComments: [],
    });

    expect(result.status).toBe("RATE_LIMITED");
    expect(result.isFresh).toBe(false);
    expect(result.verdict).toBe("NONE");
    expect(result.rateLimitedAt).toBeUndefined();
    expect(result.rateLimitWindow).toBe("long_window");
    expect(result.checkRunConclusion).toBe("neutral");
    expect(result.findings).toEqual([]);
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it("populates rateLimitedAt and burst window from short rate-limit check run on head SHA", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 11,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "neutral",
        commitSha: headSha,
        detailsUrl: null,
        output: {
          title: "CodeRabbit Review",
          summary: "Review limit reached. Please retry in 5 minutes.",
          text: null,
        },
        startedAt: null,
        completedAt: "2026-11-16T02:58:40Z",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews: [],
      conversationComments: [],
    });

    expect(result.status).toBe("RATE_LIMITED");
    expect(result.rateLimitedAt).toBe("2026-11-16T02:58:40Z");
    expect(result.rateLimitWindow).toBe("burst");
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it("classifies neutral rate-limited check run as RATE_LIMITED when a same-SHA empty reply review exists", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 12,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "neutral",
        commitSha: headSha,
        detailsUrl: null,
        output: {
          title: "Review rate limited",
          summary: "Result: Rate limited - Review rate limited",
          text: null,
        },
        startedAt: "2026-11-22T19:59:00Z",
        completedAt: "2026-11-22T20:00:00Z",
      },
    ];
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 301,
        reviewerLogin: "coderabbitai[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-11-22T20:00:05Z",
        body: "",
        bodyDigest: "d301",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("RATE_LIMITED");
    expect(result.isFresh).toBe(false);
    expect(result.verdict).toBe("NONE");
    expect(result.rateLimitedAt).toBe("2026-11-22T20:00:00Z");
    expect(result.checkRunConclusion).toBe("neutral");
    expect(result.findings).toEqual([]);
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it("classifies neutral rate-limited check run as RATE_LIMITED when a same-SHA auto-generated reply review exists", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 13,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "neutral",
        commitSha: headSha,
        detailsUrl: null,
        output: {
          title: "Review rate limited",
          summary: "Result: Rate limited - Review rate limited",
          text: null,
        },
        startedAt: "2026-11-22T19:59:00Z",
        completedAt: "2026-11-22T20:00:00Z",
      },
    ];
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 302,
        reviewerLogin: "coderabbitai[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-11-22T20:00:05Z",
        body: "<!-- coderabbit-ai-generated:v1 -->\n\n@contributor Thanks, the change addresses the issue.\n\nReview thread resolved.\n\n<!-- This is an auto-generated reply by CodeRabbit -->",
        bodyDigest: "d302",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("RATE_LIMITED");
    expect(result.isFresh).toBe(false);
    expect(result.verdict).toBe("NONE");
    expect(result.rateLimitedAt).toBe("2026-11-22T20:00:00Z");
    expect(result.checkRunConclusion).toBe("neutral");
    expect(result.findings).toEqual([]);
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it("classifies non-rate-limit neutral check run as FAILED even with a same-SHA reply review", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 14,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "neutral",
        commitSha: headSha,
        detailsUrl: null,
        output: {
          title: null,
          summary: "Completed with neutral status",
          text: null,
        },
        startedAt: null,
        completedAt: "2026-11-22T20:00:00Z",
      },
    ];
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 303,
        reviewerLogin: "coderabbitai[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-11-22T20:00:05Z",
        body: "<!-- This is an auto-generated reply by CodeRabbit -->",
        bodyDigest: "d303",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("FAILED");
    expect(result.verdict).toBe("NONE");
    expect(result.checkRunConclusion).toBe("neutral");
  });

  it("does not classify as RATE_LIMITED when a fresh substantive COMMENTED review exists on head SHA", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 15,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "neutral",
        commitSha: headSha,
        detailsUrl: null,
        output: {
          title: "Review rate limited",
          summary: "Result: Rate limited",
          text: null,
        },
        startedAt: null,
        completedAt: "2026-11-22T20:00:00Z",
      },
    ];
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 304,
        reviewerLogin: "coderabbitai[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-11-22T20:00:05Z",
        body: "<details><summary>Actionable comments outside diff</summary>\n- Potential issue: Missing check.\n</details>",
        bodyDigest: "d304",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("FAILED");
    expect(result.verdict).toBe("CHANGES_REQUESTED");
    expect(result.findings).toHaveLength(1);
  });

  it("does not classify as RATE_LIMITED when a fresh CHANGES_REQUESTED review exists even with an empty body", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 16,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "neutral",
        commitSha: headSha,
        detailsUrl: null,
        output: {
          title: "Review rate limited",
          summary: "Result: Rate limited",
          text: null,
        },
        startedAt: null,
        completedAt: "2026-11-22T20:00:00Z",
      },
    ];
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 305,
        reviewerLogin: "coderabbitai[bot]",
        state: "CHANGES_REQUESTED",
        commitSha: headSha,
        submittedAt: "2026-11-22T20:00:05Z",
        body: "",
        bodyDigest: "d305",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("FAILED");
    expect(result.verdict).toBe("CHANGES_REQUESTED");
  });

  it("classifies neutral rate-limited check run as RATE_LIMITED when only a PENDING review or older-SHA substantive review exists", () => {
    const olderSha = "oldsha0000000000000000000000000000000000";
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 17,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "neutral",
        commitSha: headSha,
        detailsUrl: null,
        output: {
          title: "Review rate limited",
          summary: "Result: Rate limited",
          text: null,
        },
        startedAt: null,
        completedAt: "2026-11-22T20:00:00Z",
      },
    ];
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 306,
        reviewerLogin: "coderabbitai[bot]",
        state: "COMMENTED",
        commitSha: olderSha,
        submittedAt: "2026-11-22T19:00:00Z",
        body: "<details><summary>Actionable comments outside diff</summary>\n- Old finding.\n</details>",
        bodyDigest: "d306",
      },
      {
        id: 307,
        reviewerLogin: "coderabbitai[bot]",
        state: "PENDING",
        commitSha: headSha,
        submittedAt: null,
        body: "Draft review",
        bodyDigest: "d307",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("RATE_LIMITED");
    expect(result.isFresh).toBe(false);
    expect(result.verdict).toBe("NONE");
    expect(result.rateLimitedAt).toBe("2026-11-22T20:00:00Z");
    expect(result.checkRunConclusion).toBe("neutral");
  });

  it("classifies rate limit comment marker in conversation comment as RATE_LIMITED", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 2,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "neutral",
        commitSha: headSha,
        detailsUrl: null,
        output: { title: null, summary: null, text: null },
        startedAt: null,
        completedAt: null,
      },
    ];
    const conversationComments: GitHubConversationComment[] = [
      {
        id: 99,
        authorLogin: "coderabbitai[bot]",
        body: "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\nFree review limit exceeded.",
        bodyDigest: "digest",
        createdAt: "2026-10-01T10:00:00Z",
        updatedAt: null,
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews: [],
      conversationComments,
    });

    expect(result.status).toBe("RATE_LIMITED");
    expect(result.isFresh).toBe(false);
  });

  it("allows newer successful check run to supersede historical rate limit comment", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 2,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "success",
        commitSha: headSha,
        detailsUrl: null,
        output: { title: null, summary: "Review completed.", text: null },
        startedAt: null,
        completedAt: null,
      },
    ];
    const conversationComments: GitHubConversationComment[] = [
      {
        id: 99,
        authorLogin: "coderabbitai[bot]",
        body: "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\nFree review limit exceeded.",
        bodyDigest: "digest",
        createdAt: "2026-10-01T10:00:00Z",
        updatedAt: null,
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews: [],
      conversationComments,
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.isFresh).toBe(true);
    expect(result.verdict).toBe("APPROVE");
  });

  it("rejects neutral check run without rate limit as FAILED rather than APPROVE", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 15,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "neutral",
        commitSha: headSha,
        detailsUrl: null,
        output: { title: null, summary: "Completed with neutral status", text: null },
        startedAt: null,
        completedAt: null,
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews: [],
      conversationComments: [],
    });

    expect(result.status).toBe("FAILED");
    expect(result.verdict).toBe("NONE");
  });

  it("preserves active CHANGES_REQUESTED review submission even with zero inline threads", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 16,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "success",
        commitSha: headSha,
        detailsUrl: null,
        output: { title: null, summary: "Checks passed", text: null },
        startedAt: null,
        completedAt: null,
      },
    ];
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 201,
        reviewerLogin: "coderabbitai[bot]",
        state: "CHANGES_REQUESTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: "Architecture changes required.",
        bodyDigest: "d1",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.isFresh).toBe(true);
    expect(result.verdict).toBe("CHANGES_REQUESTED");
  });

  it("returns PENDING when check run is in_progress or queued", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 10,
        name: "CodeRabbit",
        status: "in_progress",
        conclusion: null,
        commitSha: headSha,
        detailsUrl: null,
        output: { title: null, summary: null, text: null },
        startedAt: null,
        completedAt: null,
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews: [],
      conversationComments: [],
    });

    expect(result.status).toBe("PENDING");
    expect(result.verdict).toBe("NONE");
    expect(result.isFresh).toBe(true);
  });

  it("returns FAILED and CHANGES_REQUESTED when check run conclusion is failure", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 11,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "failure",
        commitSha: headSha,
        detailsUrl: null,
        output: { title: null, summary: "Checks failed", text: null },
        startedAt: null,
        completedAt: null,
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews: [],
      conversationComments: [],
    });

    expect(result.status).toBe("FAILED");
    expect(result.verdict).toBe("CHANGES_REQUESTED");
  });

  it("flags evaluation as STALE when check run evaluated an older commit", () => {
    const olderSha = "oldsha0000000000000000000000000000000000";
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 3,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "success",
        commitSha: olderSha,
        detailsUrl: null,
        output: { title: null, summary: "Review completed.", text: null },
        startedAt: null,
        completedAt: null,
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews: [],
      conversationComments: [],
    });

    expect(result.status).toBe("STALE");
    expect(result.isFresh).toBe(false);
    expect(result.evaluatedCommitSha).toBe(olderSha);
  });

  it("normalizes inline findings and ignores walkthrough summary comments", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 4,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "success",
        commitSha: headSha,
        detailsUrl: null,
        output: { title: null, summary: "Completed with comments", text: null },
        startedAt: null,
        completedAt: null,
      },
    ];

    const reviewThreads: GitHubReviewThread[] = [
      {
        id: "thread_summary",
        isResolved: false,
        resolvedByLogin: null,
        isOutdated: false,
        path: "README.md",
        line: 1,
        originalLine: 1,
        comments: [
          {
            id: "c_summary",
            authorLogin: "coderabbitai[bot]",
            body: "<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n# Summary of changes",
            bodyDigest: "ds",
            path: "README.md",
            line: 1,
            originalLine: 1,
            commitSha: headSha,
            createdAt: "2026-10-01T10:00:00Z",
            updatedAt: "2026-10-01T10:00:00Z",
          },
        ],
      },
      {
        id: "thread_1",
        isResolved: false,
        resolvedByLogin: null,
        isOutdated: false,
        path: "src/auth/jwt.ts",
        line: 42,
        originalLine: 42,
        comments: [
          {
            id: "comment_1",
            authorLogin: "coderabbitai[bot]",
            body: "Potential issue:\n\nMissing expiration verification in token validation.",
            bodyDigest: "d1",
            path: "src/auth/jwt.ts",
            line: 42,
            originalLine: 42,
            commitSha: headSha,
            createdAt: "2026-10-01T10:00:00Z",
            updatedAt: "2026-10-01T10:00:00Z",
          },
        ],
      },
      {
        id: "thread_2",
        isResolved: true,
        resolvedByLogin: "gordonpn",
        isOutdated: false,
        path: "src/auth/jwt.ts",
        line: 55,
        originalLine: 55,
        comments: [
          {
            id: "comment_2",
            authorLogin: "coderabbitai[bot]",
            body: "Refactor suggestion:\n\nConsider caching decoded header.",
            bodyDigest: "d2",
            path: "src/auth/jwt.ts",
            line: 55,
            originalLine: 55,
            commitSha: headSha,
            createdAt: "2026-10-01T10:00:00Z",
            updatedAt: "2026-10-01T10:00:00Z",
          },
        ],
      },
      {
        id: "thread_3",
        isResolved: false,
        resolvedByLogin: null,
        isOutdated: false,
        path: "src/auth/jwt.ts",
        line: 70,
        originalLine: 70,
        comments: [
          {
            id: "comment_3",
            authorLogin: "coderabbitai[bot]",
            body: "Critical security vulnerability in hash algorithm.",
            bodyDigest: "d3",
            path: "src/auth/jwt.ts",
            line: 70,
            originalLine: 70,
            commitSha: headSha,
            createdAt: "2026-10-01T10:00:00Z",
            updatedAt: "2026-10-01T10:00:00Z",
          },
        ],
      },
      {
        id: "thread_4",
        isResolved: false,
        resolvedByLogin: null,
        isOutdated: false,
        path: "src/auth/jwt.ts",
        line: 85,
        originalLine: 85,
        comments: [
          {
            id: "comment_4",
            authorLogin: "coderabbitai[bot]",
            body: "Nitpick style formatting issue.",
            bodyDigest: "d4",
            path: "src/auth/jwt.ts",
            line: 85,
            originalLine: 85,
            commitSha: headSha,
            createdAt: "2026-10-01T10:00:00Z",
            updatedAt: "2026-10-01T10:00:00Z",
          },
        ],
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads,
      reviews: [],
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.isFresh).toBe(true);
    expect(result.verdict).toBe("CHANGES_REQUESTED");
    expect(result.findings).toHaveLength(4);

    const [f1, f2, f3, f4] = result.findings;
    expect(f1?.severity).toBe("HIGH");
    expect(f1?.isBlocking).toBe(true);

    expect(f2?.severity).toBe("MEDIUM");
    expect(f2?.isBlocking).toBe(false);

    expect(f3?.severity).toBe("BLOCKER");
    expect(f3?.isBlocking).toBe(true);

    expect(f4?.severity).toBe("LOW");
    expect(f4?.isBlocking).toBe(false);
  });

  it("normalizes fresh successful check run without findings as APPROVE", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 5,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "success",
        commitSha: headSha,
        detailsUrl: null,
        output: { title: null, summary: "No issues found.", text: null },
        startedAt: null,
        completedAt: null,
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews: [],
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.isFresh).toBe(true);
    expect(result.verdict).toBe("APPROVE");
    expect(result.findings).toHaveLength(0);
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it("ignores rate limit comments from untrusted authors", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 99,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "success",
        commitSha: headSha,
        detailsUrl: null,
        output: { title: null, summary: null, text: null },
        startedAt: null,
        completedAt: null,
      },
    ];
    const conversationComments: GitHubConversationComment[] = [
      {
        id: 991,
        authorLogin: "untrusted-user",
        body: "Review limit reached. You have used all free OSS reviews.",
        bodyDigest: "d991",
        createdAt: "2026-10-01T10:00:00Z",
        updatedAt: null,
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews: [],
      conversationComments,
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("APPROVE");
  });

  it("parses actionable review body sections outside diff threads", () => {
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 801,
        reviewerLogin: "coderabbitai[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `<details>
<summary>Actionable comments outside diff</summary>
- Potential issue: Missing validation on input handler.
</details>
<details>
<summary>Nitpicks</summary>
* Typo in log message.
</details>`,
        bodyDigest: "d801",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0]?.severity).toBe("HIGH");
    expect(result.findings[0]?.isBlocking).toBe(true);
    expect(result.findings[1]?.severity).toBe("LOW");
    expect(result.findings[1]?.isBlocking).toBe(false);
  });

  it("handles nested details tags and blockquoted findings in review body", () => {
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 802,
        reviewerLogin: "coderabbitai[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `<details>
<summary>Actionable comments outside diff</summary>
<details>
<summary>Sub-group</summary>
> Critical security finding: Plaintext secret exposed in handler.
</details>
- [ ] Checklist item ignored
> Non-bullet actionable warning: Missing rate limit on public endpoint.
</details>`,
        bodyDigest: "d802",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0]?.severity).toBe("BLOCKER");
    expect(result.findings[0]?.isBlocking).toBe(true);
    expect(result.findings[0]?.title).toBe(
      "Critical security finding: Plaintext secret exposed in handler.",
    );
    expect(result.findings[1]?.severity).toBe("MEDIUM");
    expect(result.findings[1]?.isBlocking).toBe(true);
  });

  it("ignores horizontal rules in CodeRabbit v1 Actionable comments layout before autofix checkbox", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 21,
        name: "CodeRabbit",
        status: "completed",
        conclusion: "success",
        commitSha: headSha,
        detailsUrl: null,
        output: { title: null, summary: "Review completed.", text: null },
        startedAt: null,
        completedAt: null,
      },
    ];
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 803,
        reviewerLogin: "coderabbitai[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `<!-- coderabbit-ai-generated:v1 -->

**Actionable comments posted: 1**

## Actionable comments

<details>
<summary>Outside diff range comments (1)</summary>
</details>

---

<!-- autofix_checkbox_start -->
- [ ] <!-- {"checkboxId":"4b0d0e0a-96d7-4f10-b296-3a18ea78f0b9"} --> Fix comments: Fix CodeRabbit comments on this PR`,
        bodyDigest: "d803",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("APPROVE");
    expect(result.findings).toEqual([]);
  });

  it("ignores asterisk, underscore, spaced, and blockquoted Markdown thematic breaks in review body", () => {
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 804,
        reviewerLogin: "coderabbitai[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `## Actionable comments

---
***
___
- - -
* * *
_ _ _
> ---
> - - -
* ---

<details>
<summary>Nitpicks</summary>
---
***
___
- - -
</details>`,
        bodyDigest: "d804",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("APPROVE");
    expect(result.findings).toEqual([]);
  });

  it("retains genuine outside-diff findings alongside thematic breaks as blocking findings", () => {
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 805,
        reviewerLogin: "coderabbitai[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `## Actionable comments

<details>
<summary>Actionable comments outside diff</summary>

---

- Potential issue: Missing authentication guard on admin route.

***

> Refactor suggestion: Extract shared validation helper.

___

</details>

- - -`,
        bodyDigest: "d805",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("CHANGES_REQUESTED");
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0]?.id).toBe("coderabbit_review_805_2");
    expect(result.findings[0]?.severity).toBe("HIGH");
    expect(result.findings[0]?.isBlocking).toBe(true);
    expect(result.findings[0]?.title).toBe(
      "Potential issue: Missing authentication guard on admin route.",
    );
    expect(result.findings[1]?.id).toBe("coderabbit_review_805_4");
    expect(result.findings[1]?.severity).toBe("MEDIUM");
    expect(result.findings[1]?.isBlocking).toBe(true);
    expect(result.findings[1]?.title).toBe(
      "Refactor suggestion: Extract shared validation helper.",
    );
  });

  it("ignores nested blockquote, plus-bullet, and ordered-list separators while keeping finding IDs stable", () => {
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 806,
        reviewerLogin: "coderabbitai[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `## Actionable comments

<details>
<summary>Actionable comments outside diff</summary>
- Potential issue: First finding keeps slot 1.
> > ---
> > - - -
+ ---
1. ---
2) ***
> > Critical security finding: Nested blockquote finding keeps slot 7.
1. Refactor suggestion: Numbered bullet finding keeps slot 8.
+ Potential issue: Plus bullet finding keeps slot 9.
</details>`,
        bodyDigest: "d806",
      },
    ];

    const result = normalizeCodeRabbitReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("CHANGES_REQUESTED");
    expect(result.findings).toHaveLength(4);
    expect(result.findings[0]?.id).toBe("coderabbit_review_806_1");
    expect(result.findings[0]?.severity).toBe("HIGH");
    expect(result.findings[1]?.id).toBe("coderabbit_review_806_7");
    expect(result.findings[1]?.severity).toBe("BLOCKER");
    expect(result.findings[1]?.title).toBe(
      "Critical security finding: Nested blockquote finding keeps slot 7.",
    );
    expect(result.findings[2]?.id).toBe("coderabbit_review_806_8");
    expect(result.findings[2]?.severity).toBe("MEDIUM");
    expect(result.findings[2]?.title).toBe(
      "Refactor suggestion: Numbered bullet finding keeps slot 8.",
    );
    expect(result.findings[3]?.id).toBe("coderabbit_review_806_9");
    expect(result.findings[3]?.severity).toBe("HIGH");
    expect(result.findings[3]?.title).toBe("Potential issue: Plus bullet finding keeps slot 9.");
  });
});
