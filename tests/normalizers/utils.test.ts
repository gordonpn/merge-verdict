import { describe, expect, it } from "vitest";
import type { GitHubCheckRun } from "../../src/collector/github-collector.js";
import {
  classifyRateLimitWindow,
  parseIsoTimestamp,
  rateLimitCheckTimestamp,
} from "../../src/normalizers/utils.js";

describe("rate-limit window classification", () => {
  it.each([
    ["Usage limit reached; retry in 5 minutes", "burst"],
    [
      "Review limit reached. Please retry in 5 minutes. This has failed for the last 3 days.",
      "burst",
    ],
    ["Review budget exhausted; retry in 30 seconds", "burst"],
    ["Codex usage limits reached; retry in 5 minutes", "burst"],
    ["Usage limit reached", "burst"],
    ["Review budget exhausted", "burst"],
    ["Codex usage limits reached", "long_window"],
    ["Review budget exhausted for the last 7 days", "long_window"],
    ["Rate limited; retry in 119 minutes", "burst"],
    ["Rate limited; retry in 120 minutes", "long_window"],
    ["Rate limited; retry in 7200 seconds", "long_window"],
    ["Rate limited; retry in 1 hour", "burst"],
    ["Rate limited; retry in 2 hours", "long_window"],
    ["Review limit reached; retry in 1.5 hours. Wait for the free limit to reset", "burst"],
    ["Review limit reached; retry in 2.5 hours", "long_window"],
    ["Insufficient remaining quota", "long_window"],
    ["Daily review quota exhausted", "long_window"],
    ["Wait for the free limit to reset", "long_window"],
    ["Rate limited; retry in 2 days", "long_window"],
    ["Wait 10 minutes before retrying. Wait for the free limit to reset.", "burst"],
    ["Retry in about 1.5 hours. Wait for the free limit to reset.", "burst"],
    ["Resets in about 2.5 hours", "long_window"],
    ["Wait 2.5 hours", "long_window"],
    ["Resets in 1.5 days", "long_window"],
    ["Review again in 2.5 hours", "long_window"],
    ["Retry in 0.0625 days. Wait for the free limit to reset.", "burst"],
    ["Retry in 0.1 days", "long_window"],
    ["Retry in 0.01 weeks", "burst"],
    ["Retry in 0.02 weeks", "long_window"],
    ["Wait 1 month", "long_window"],
    [
      "Sorry, you've used your review budget for the last 7 days. You can request another review in 26 minutes.",
      "burst",
    ],
    [
      "Sorry, you've used your review budget for the last 7 days. You can request another review in 12 hours and 26 minutes.",
      "long_window",
    ],
  ] as const)("classifies %s as %s", (text, window) => {
    expect(classifyRateLimitWindow(text)).toBe(window);
  });
});

function makeCheckRun(overrides: Partial<GitHubCheckRun> = {}): GitHubCheckRun {
  return {
    id: 1,
    name: "CodeRabbit",
    status: "completed",
    conclusion: "neutral",
    commitSha: "head-sha",
    detailsUrl: null,
    startedAt: "2026-11-19T12:00:00Z",
    completedAt: "2026-11-19T12:00:00Z",
    output: {
      title: "Review limit reached",
      summary: null,
      text: null,
    },
    ...overrides,
  };
}

describe("parseIsoTimestamp", () => {
  it("accepts valid UTC ISO datetimes and rejects invalid or empty values", () => {
    expect(parseIsoTimestamp("2026-11-19T12:00:00Z")).toBe("2026-11-19T12:00:00Z");
    expect(parseIsoTimestamp("not-a-timestamp")).toBeUndefined();
    expect(parseIsoTimestamp(null)).toBeUndefined();
    expect(parseIsoTimestamp(undefined)).toBeUndefined();
  });
});

describe("rateLimitCheckTimestamp", () => {
  const patterns = [/review limit/i] as const;

  it.each([/review limit/gi, /review limit/iy])(
    "matches repeatedly without mutating frozen caller patterns (%s)",
    (pattern) => {
      pattern.lastIndex = 7;
      Object.freeze(pattern);
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(rateLimitCheckTimestamp(makeCheckRun(), "head-sha", [pattern])).toBe(
          "2026-11-19T12:00:00Z",
        );
        expect(pattern.lastIndex).toBe(7);
      }
    },
  );

  it("returns undefined for missing, stale, or incomplete check runs", () => {
    expect(rateLimitCheckTimestamp(undefined, "head-sha", patterns)).toBeUndefined();
    expect(
      rateLimitCheckTimestamp(makeCheckRun({ commitSha: "old-sha" }), "head-sha", patterns),
    ).toBeUndefined();
    expect(
      rateLimitCheckTimestamp(makeCheckRun({ status: "in_progress" }), "head-sha", patterns),
    ).toBeUndefined();
  });

  it("returns completedAt only when output matches and completedAt is a valid UTC timestamp", () => {
    expect(rateLimitCheckTimestamp(makeCheckRun(), "head-sha", patterns)).toBe(
      "2026-11-19T12:00:00Z",
    );
    expect(
      rateLimitCheckTimestamp(
        makeCheckRun({ output: { title: "Completed", summary: null, text: null } }),
        "head-sha",
        patterns,
      ),
    ).toBeUndefined();
    expect(
      rateLimitCheckTimestamp(makeCheckRun({ completedAt: null }), "head-sha", patterns),
    ).toBeUndefined();
  });
});
