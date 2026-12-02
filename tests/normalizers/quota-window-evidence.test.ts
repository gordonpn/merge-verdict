import { describe, expect, it } from "vitest";
import type {
  GitHubCheckRun,
  GitHubConversationComment,
} from "../../src/collector/github-collector.js";
import { normalizeCodeRabbitReviewer } from "../../src/normalizers/coderabbit.js";
import { normalizeSourceryReviewer } from "../../src/normalizers/sourcery.js";

const headSha = "head";
const completedAt = "2026-11-19T12:00:00Z";
const updatedAt = "2026-11-19T12:01:00Z";

function check(
  name: string,
  text: string,
  overrides: Partial<GitHubCheckRun> = {},
): GitHubCheckRun {
  return {
    id: 1,
    name,
    status: "completed",
    conclusion: "neutral",
    commitSha: headSha,
    detailsUrl: null,
    startedAt: null,
    completedAt,
    output: { title: text, summary: null, text: null },
    ...overrides,
  };
}

function comment(
  authorLogin: string,
  body: string,
  overrides: Partial<GitHubConversationComment> = {},
): GitHubConversationComment {
  return {
    id: 1,
    authorLogin,
    body,
    bodyDigest: "digest",
    createdAt: updatedAt,
    updatedAt,
    ...overrides,
  };
}

describe.each([
  {
    name: "CodeRabbit",
    author: "coderabbitai[bot]",
    generic: "Result: Rate limited",
    quota: "Review limit reached. Wait for the free limit to reset",
    normalize: normalizeCodeRabbitReviewer,
  },
  {
    name: "Sourcery review",
    author: "sourcery-ai[bot]",
    generic: "Rate limit hit",
    quota: "Review budget exhausted for the last 7 days",
    normalize: normalizeSourceryReviewer,
  },
])("$name quota evidence", ({ name, author, generic, quota, normalize }) => {
  it("pairs a newer eligible quota comment with its own timestamp", () => {
    const result = normalize({
      headSha,
      checkRuns: [check(name, generic)],
      conversationComments: [comment(author, quota)],
    });

    expect(result).toMatchObject({
      status: "RATE_LIMITED",
      rateLimitWindow: "long_window",
      rateLimitedAt: updatedAt,
    });
  });

  it.each(["missing", "stale", "incomplete", "invalid-date", "invalid-comment-date"])(
    "does not start a comment timer with %s provenance",
    (kind) => {
      const run = check(name, generic, {
        ...(kind === "stale" ? { commitSha: "older" } : {}),
        ...(kind === "incomplete" ? { status: "in_progress" } : {}),
        ...(kind === "invalid-date" ? { completedAt: "invalid" } : {}),
      });
      const quotaComment = comment(
        author,
        quota,
        kind === "invalid-comment-date" ? { updatedAt: "invalid" } : {},
      );

      const result = normalize({
        headSha,
        checkRuns: kind === "missing" ? [] : [run],
        conversationComments: [quotaComment],
      });

      expect(result.rateLimitedAt).toBeUndefined();
    },
  );

  it("uses creation time only when the selected comment has no update", () => {
    const result = normalize({
      headSha,
      checkRuns: [check(name, generic)],
      conversationComments: [comment(author, quota, { updatedAt: null })],
    });

    expect(result.rateLimitedAt).toBe(updatedAt);
  });

  it.each(["absent", "untrusted", "old"])(
    "keeps generic check evidence when comment is %s",
    (kind) => {
      const comments =
        kind === "absent"
          ? []
          : [
              comment(
                kind === "untrusted" ? "attacker" : author,
                quota,
                kind === "old" ? { updatedAt: "2026-11-19T11:00:00Z" } : {},
              ),
            ];

      const result = normalize({
        headSha,
        checkRuns: [check(name, generic)],
        conversationComments: comments,
      });

      expect(result).toMatchObject({
        status: "RATE_LIMITED",
        rateLimitWindow: "burst",
        rateLimitedAt: completedAt,
      });
    },
  );
});
