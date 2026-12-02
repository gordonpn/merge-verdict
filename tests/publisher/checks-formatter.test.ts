import { describe, expect, it } from "vitest";
import { createReviewSnapshot, type NormalizedFinding } from "../../src/models/index.js";
import { formatChecksReport } from "../../src/publisher/checks-formatter.js";

const evaluatedAt = "2026-11-11T12:00:00.000Z";
function finding(overrides: Partial<NormalizedFinding> = {}): NormalizedFinding {
  return {
    id: "f1",
    reviewerId: "reviewer",
    title: "Fix this",
    description: "Details",
    severity: "HIGH",
    isBlocking: true,
    isResolved: false,
    filePath: "src/file.ts",
    lineNumber: 3,
    ...overrides,
  };
}
function snapshot(findings: NormalizedFinding[] = []) {
  return createReviewSnapshot({
    repository: "owner/repo",
    pullRequestNumber: 1,
    headSha: "head",
    baseSha: "base",
    isDraft: false,
    capturedAt: evaluatedAt,
    reviewers: {
      reviewer: {
        reviewerId: "reviewer",
        reviewerName: "Reviewer",
        status: "COMPLETED",
        evaluatedCommitSha: "head",
        isFresh: true,
        verdict: "COMMENTED",
        findings,
        checkRunConclusion: "success",
      },
    },
    checkRuns: {
      test: { name: "test", status: "completed", conclusion: "success", commitSha: "head" },
    },
    unresolvedThreadCount: findings.length,
    blockingDecisionCount: 0,
  });
}
const options = { verdict: "FAIL" as const, evaluatedAt, requiredChecks: ["test", "missing"] };
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing test fixture value");
  return value;
}

describe("formatChecksReport", () => {
  it("renders verdict and audit metadata with reviewer, check and unresolved finding tables", () => {
    const input = snapshot([finding()]);
    const report = formatChecksReport(input, options);
    expect(report.output.title).toBe("Merge Verdict: FAIL");
    for (const text of [
      input.stateFingerprint,
      evaluatedAt,
      "Reviewer completion",
      "Required checks",
      "Unresolved findings",
      "Fix this",
      "missing",
      "MISSING",
    ])
      expect(report.output.text).toContain(text);
    expect(report.output.summary).toContain("1 unresolved findings");
  });
  it("does not present a stale check or reviewer as fresh despite stored isFresh", () => {
    const input = snapshot();
    required(input.reviewers.reviewer).evaluatedCommitSha = "old";
    required(input.checkRuns.test).commitSha = "old";
    const text = formatChecksReport(input, options).output.text;
    expect(text).toContain("old");
    expect(text.match(/stale/g)?.length).toBe(2);
  });
  it("escapes untrusted Markdown and HTML so a title cannot inject rows or images", () => {
    const text = formatChecksReport(
      snapshot([finding({ title: "<script>\n| ![x](url) `x` *x*" })]),
      options,
    ).output.text;
    expect(text).toContain("&lt;script&gt;");
    expect(text).toContain("&#124;");
    expect(text).not.toContain("<script>");
    expect(text).not.toContain("![x]");
    expect(text).not.toContain("`x`");
  });
  it("excludes resolved findings from reports and annotations", () => {
    const report = formatChecksReport(
      snapshot([finding({ isResolved: true, title: "Already fixed" })]),
      options,
    );
    expect(report.output.text).not.toContain("Already fixed");
    expect(report.annotationBatches).toEqual([]);
  });
  it("batches 101 annotations into 50, 50 and 1", () => {
    const report = formatChecksReport(
      snapshot(Array.from({ length: 101 }, (_, i) => finding({ id: `f${i}` }))),
      options,
    );
    expect(report.annotationBatches.map((batch) => batch.length)).toEqual([50, 50, 1]);
    expect(report.annotationBatches[0]?.[0]).toMatchObject({
      path: "src/file.ts",
      start_line: 3,
      end_line: 3,
      annotation_level: "failure",
    });
  });
  it.each([undefined, "", "/tmp/file", "../file", "src/../file", "C:\\file", "src\\file"])(
    "does not invent annotations for invalid path %s",
    (filePath) => {
      const item = finding();
      if (filePath === undefined) delete item.filePath;
      else item.filePath = filePath;
      expect(formatChecksReport(snapshot([item]), options).annotationBatches).toEqual([]);
    },
  );
  it("keeps file-level and general findings visible without inventing line annotations", () => {
    const item = finding();
    delete item.lineNumber;
    const report = formatChecksReport(snapshot([item]), options);
    expect(report.output.text).toContain("Fix this");
    expect(report.annotationBatches).toEqual([]);
  });
  it.each([undefined, "src/file.ts"])(
    "retains actionable details without annotations at %s",
    (filePath) => {
      const item = finding({
        description: "Repair the missing guard",
        rawCommentUrl: "https://github.com/owner/repo/pull/1#discussion_r1",
      });
      delete item.lineNumber;
      if (filePath === undefined) delete item.filePath;
      else item.filePath = filePath;
      const report = formatChecksReport(snapshot([item]), options);
      expect(report.output.text).toContain("Repair the missing guard");
      expect(report.output.text).toContain(
        "[Source](<https://github.com/owner/repo/pull/1#discussion_r1>)",
      );
      expect(report.annotationBatches).toEqual([]);
    },
  );
  it("escapes descriptions and source-link Markdown delimiters", () => {
    const text = formatChecksReport(
      snapshot([
        finding({
          description: "<img>\n| ![injected](bad) `code`",
          rawCommentUrl: "https://example.com/a)[injected](bad)|x",
        }),
      ]),
      options,
    ).output.text;
    expect(text).toContain("&lt;img&gt;<br>&#124; !&#91;injected&#93;(bad) &#96;code&#96;");
    expect(text).toContain("https://example.com/a%29%5Binjected%5D%28bad%29%7Cx");
    expect(text).not.toContain("![injected]");
  });
  it.each([
    "javascript:alert(1)",
    "data:text/html,bad",
    "https://user:secret@example.com/x",
    `https://example.com/${"x".repeat(2000)}`,
  ])("does not render unsafe or oversized source %s", (rawCommentUrl) => {
    const text = formatChecksReport(
      snapshot([finding({ rawCommentUrl, description: "Actionable" })]),
      options,
    ).output.text;
    expect(text).toContain("Actionable");
    expect(text).not.toContain("[Source]");
  });
  it("rejects malformed source URLs through snapshot validation", () => {
    expect(() =>
      formatChecksReport(snapshot([finding({ rawCommentUrl: "not a URL" })]), options),
    ).toThrow();
  });
  it("counts omitted oversized escaped rows exactly within the report budget", () => {
    const report = formatChecksReport(
      snapshot(
        Array.from({ length: 150 }, (_, i) =>
          finding({
            id: `f${i}`,
            title: "Title",
            description: "<|".repeat(70000),
            rawCommentUrl: "https://example.com/x",
          }),
        ),
      ),
      options,
    );
    const rendered = report.output.text
      .split("\n")
      .filter((line) => line.startsWith("| reviewer | HIGH | Title |")).length;
    expect(rendered).toBeGreaterThan(0);
    expect(report.output.text).toContain(`${150 - rendered} finding rows omitted`);
    expect(Buffer.byteLength(report.output.text)).toBeLessThanOrEqual(60000);
    expect(report.annotationBatches.map((batch) => batch.length)).toEqual([50, 50, 50]);
  });
  it("bounds multibyte report text and annotation messages while reporting omissions", () => {
    const huge = "\u4e00".repeat(70000);
    const report = formatChecksReport(
      snapshot(
        Array.from({ length: 150 }, (_, i) =>
          finding({ id: `f${i}`, title: huge, description: huge }),
        ),
      ),
      options,
    );
    expect(Buffer.byteLength(report.output.text, "utf8")).toBeLessThanOrEqual(60000);
    expect(report.output.text).toMatch(/\d+ finding rows omitted/);
    expect(report.output.text).not.toContain("\ufffd");
    expect(
      Buffer.byteLength(required(report.annotationBatches[0]?.[0]).message),
    ).toBeLessThanOrEqual(4000);
  });
  it("sorts evidence deterministically without mutating the snapshot", () => {
    const input = snapshot([finding({ id: "z" }), finding({ id: "a" })]);
    const original = structuredClone(input);
    const first = formatChecksReport(input, options);
    required(input.reviewers.reviewer).findings.reverse();
    expect(formatChecksReport(input, options)).toEqual(first);
    required(input.reviewers.reviewer).findings.reverse();
    expect(input).toEqual(original);
  });
  it("renders an empty evidence set explicitly", () => {
    const input = snapshot();
    input.reviewers = {};
    input.checkRuns = {};
    const report = formatChecksReport(input, {
      verdict: "PENDING",
      evaluatedAt,
      requiredChecks: [],
    });
    expect(report.output.text).toContain("No reviewer records");
    expect(report.output.text).toContain("No required checks configured");
    expect(report.output.text).toContain("No unresolved findings");
  });
  it("rejects arbitrarily long fractional timestamp metadata before rendering", () => {
    const evaluatedAt = `2026-11-11T12:00:00.${"1".repeat(70000)}Z`;
    expect(() => formatChecksReport(snapshot(), { ...options, evaluatedAt })).toThrow();
  });
  it.each(["toString", "constructor", "__proto__"])(
    "treats absent prototype-named check %s as missing",
    (name) => {
      const input = snapshot();
      input.checkRuns = {};
      expect(
        formatChecksReport(input, { ...options, requiredChecks: [name] }).output.text,
      ).toContain("MISSING");
    },
  );
  it("renders an Applied waivers audit table and summary count when waivers were applied", () => {
    const report = formatChecksReport(snapshot(), {
      verdict: "PASS",
      evaluatedAt,
      requiredChecks: ["test"],
      appliedWaivers: [
        {
          targetType: "reviewer",
          targetId: "deepseek-review",
          headSha: "a".repeat(40),
          actor: "gordonpn",
          authorAssociation: "OWNER",
          reason: "Confirmed false positive | safe",
          commentId: 501,
          createdAt: evaluatedAt,
        },
        {
          targetType: "finding",
          targetId: "b-finding",
          headSha: "a".repeat(40),
          actor: "gordonpn",
          authorAssociation: "MEMBER",
          reason: "Second finding",
          commentId: 503,
          createdAt: evaluatedAt,
        },
        {
          targetType: "finding",
          targetId: "a-finding",
          headSha: "a".repeat(40),
          actor: "gordonpn",
          authorAssociation: "MEMBER",
          reason: "First finding",
          commentId: 502,
          createdAt: evaluatedAt,
        },
      ],
    });
    expect(report.output.summary).toContain("3 applied waivers");
    expect(report.output.text).toContain("## Applied waivers");
    const waiverSection = report.output.text.slice(
      report.output.text.indexOf("## Applied waivers"),
    );
    expect(waiverSection.indexOf("a-finding")).toBeGreaterThan(-1);
    expect(waiverSection.indexOf("a-finding")).toBeLessThan(waiverSection.indexOf("b-finding"));
    expect(waiverSection.indexOf("b-finding")).toBeLessThan(
      waiverSection.indexOf("deepseek-review"),
    );
    expect(report.output.text).toContain("deepseek-review");
    expect(report.output.text).toContain("gordonpn");
    expect(report.output.text).toContain("OWNER");
    expect(report.output.text).toContain("Confirmed false positive &#124; safe");
    expect(report.output.text).toContain("501");

    const noWaiverReport = formatChecksReport(snapshot(), {
      verdict: "PASS",
      evaluatedAt,
      requiredChecks: ["test"],
      appliedWaivers: [],
    });
    expect(noWaiverReport.output.summary).not.toContain("applied waivers");
    expect(noWaiverReport.output.text).not.toContain("## Applied waivers");
  });

  it("omits waived non-thread findings from Unresolved findings and annotations while preserving open threads", () => {
    const withFindings = snapshot([
      finding({ id: "waived-sticky", title: "Waived sticky issue", threadId: undefined }),
      finding({ id: "open-thread", title: "Open thread issue", threadId: "thread-1" }),
    ]);
    const report = formatChecksReport(withFindings, {
      verdict: "FAIL",
      evaluatedAt,
      requiredChecks: ["test"],
      appliedWaivers: [
        {
          targetType: "finding",
          targetId: "reviewer/waived-sticky",
          headSha: "a".repeat(40),
          actor: "gordonpn",
          authorAssociation: "OWNER",
          reason: "Known false positive",
          commentId: 601,
          createdAt: evaluatedAt,
        },
      ],
    });
    expect(report.output.summary).toContain("1 unresolved findings, 1 applied waivers");
    expect(report.output.text).not.toContain("Waived sticky issue");
    expect(report.output.text).toContain("Open thread issue");
    expect(report.annotationBatches.flat().map((a) => a.message)).toEqual([
      "Open thread issue\n\nDetails",
    ]);
  });

  it("keeps a raw slash finding id visible when the waiver names the qualified form", () => {
    const input = createReviewSnapshot({
      repository: "owner/repo",
      pullRequestNumber: 1,
      headSha: "head",
      baseSha: "base",
      isDraft: false,
      capturedAt: evaluatedAt,
      reviewers: {
        reviewer: {
          reviewerId: "reviewer",
          reviewerName: "Reviewer",
          status: "COMPLETED",
          evaluatedCommitSha: "head",
          isFresh: true,
          verdict: "COMMENTED",
          findings: [finding({ id: "f", title: "Qualified target" })],
          checkRunConclusion: "success",
        },
        r1: {
          reviewerId: "r1",
          reviewerName: "R1",
          status: "COMPLETED",
          evaluatedCommitSha: "head",
          isFresh: true,
          verdict: "COMMENTED",
          findings: [finding({ id: "reviewer/f", reviewerId: "r1", title: "Raw slash id" })],
          checkRunConclusion: "success",
        },
      },
      checkRuns: {
        test: { name: "test", status: "completed", conclusion: "success", commitSha: "head" },
      },
      unresolvedThreadCount: 0,
      blockingDecisionCount: 0,
    });
    const text = formatChecksReport(input, {
      verdict: "FAIL",
      evaluatedAt,
      requiredChecks: ["test"],
      appliedWaivers: [
        {
          targetType: "finding",
          targetId: "reviewer/f",
          headSha: "a".repeat(40),
          actor: "gordonpn",
          authorAssociation: "OWNER",
          reason: "Scoped waiver",
          commentId: 701,
          createdAt: evaluatedAt,
        },
      ],
    }).output.text;

    expect(text).toContain("Raw slash id");
    expect(text).not.toContain("Qualified target");
  });

  it("reserves report space for Applied waivers even when unresolved findings exceed the row budget", () => {
    const manyFindings = Array.from({ length: 80 }, (_, index) =>
      finding({
        id: `bulk-${index}`,
        title: `Bulk finding ${index}`,
        description: "x".repeat(900),
      }),
    );
    const report = formatChecksReport(snapshot(manyFindings), {
      verdict: "FAIL",
      evaluatedAt,
      requiredChecks: ["test"],
      appliedWaivers: [
        {
          targetType: "reviewer",
          targetId: "other-reviewer",
          headSha: "b".repeat(40),
          actor: "gordonpn",
          authorAssociation: "OWNER",
          reason: "Preserved audit trail under heavy findings",
          commentId: 602,
          createdAt: evaluatedAt,
        },
      ],
    });
    expect(report.output.text).toContain("Preserved audit trail under heavy findings");
    expect(report.output.text).toContain("other-reviewer");
    expect(report.output.text).toContain("0 waiver rows omitted");
  });
});
