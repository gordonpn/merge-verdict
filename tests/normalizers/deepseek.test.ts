import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type {
  GitHubCheckRun,
  GitHubReviewSubmission,
} from "../../src/collector/github-collector.js";
import { createDefaultConfig } from "../../src/models/config.js";
import { ReviewerExecutionRecordSchema } from "../../src/models/reviewer.js";
import { createReviewSnapshot } from "../../src/models/snapshot.js";
import { deepSeekNormalizer, normalizeDeepSeekReviewer } from "../../src/normalizers/deepseek.js";
import { evaluatePolicy } from "../../src/policy/evaluator.js";

describe("normalizeDeepSeekReviewer", () => {
  const headSha = "6ad1952e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c";

  function makeSubsectionReview(verdict: string, boundary: string): GitHubReviewSubmission {
    const body = readFileSync(
      new URL("../fixtures/deepseek/subsection-findings.md", import.meta.url),
      "utf8",
    )
      .replace("{{verdict}}", verdict)
      .replace("{{boundary}}", boundary);
    return {
      id: 600,
      reviewerLogin: "github-actions[bot]",
      state: "COMMENTED",
      commitSha: headSha,
      submittedAt: "2026-11-22T04:00:00Z",
      body,
      bodyDigest: "subsections",
    };
  }

  function makeVerdictReview(body: string): GitHubReviewSubmission {
    return { ...makeSubsectionReview("BLOCK", "## Missing Verification"), body };
  }

  function makeSectionSelectionReview(
    opening: string,
    closing: string,
    heading: string | null,
    lineEnding: string,
  ): GitHubReviewSubmission {
    const actual = heading
      ? readFileSync(new URL("../fixtures/deepseek/actual-section.md", import.meta.url), "utf8")
          .replace("{{heading}}", heading)
          .trimEnd()
      : "";
    const body = readFileSync(
      new URL("../fixtures/deepseek/section-selection.md", import.meta.url),
      "utf8",
    )
      .replace("{{opening}}", opening)
      .replace("{{closing}}", closing)
      .replace("{{example_heading}}", heading ?? "###")
      .replaceAll("{{example_indent}}", heading?.match(/^ */)?.[0] ?? "")
      .replace("{{actual}}", actual)
      .replaceAll("\n", lineEnding);
    return makeVerdictReview(body);
  }

  it.each([
    ["```markdown", "```", "##", "\n"],
    ["~~~markdown", "~~~", "###", "\n"],
    ["   ````markdown", "   `````", "###", "\r\n"],
    ["   ~~~~markdown", "   ~~~~~", "##", "\r\n"],
    ["- Example:\n    ```markdown", "    ```", "  ##", "\n"],
  ])(
    "ignores a fenced heading before the actual section (%s)",
    (opening, closing, heading, eol) => {
      const review = makeSectionSelectionReview(opening, closing, heading, eol);

      const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

      expect(result.status).toBe("COMPLETED");
      expect(result.verdict).toBe("CHANGES_REQUESTED");
      expect(result.findings).toEqual([
        {
          id: "deepseek_finding_1",
          reviewerId: "deepseek-review",
          title: "HIGH - Retain the actual finding",
          description: "HIGH - Retain the actual finding\nActual finding evidence.",
          severity: "HIGH",
          isBlocking: true,
          isResolved: false,
        },
      ]);
    },
  );

  it.each([
    ["```markdown", "```"],
    ["~~~markdown", "~~~"],
    ["````markdown", "```"],
    ["~~~markdown", "```"],
    ["```markdown", ""],
  ])("excludes findings when headings only occur in a fence (%s)", (opening, closing) => {
    const review = makeSectionSelectionReview(opening, closing, null, "\n");

    const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

    expect(result.findings).toEqual([]);
    expect(result.verdict).toBe("CHANGES_REQUESTED");
  });

  it.each(["**Verdict:** `APPROVE`", "__Verdict:__ ~~APPROVE~~", "**Verdict:** _APPROVE_"])(
    "rejects code or strike delimiters in a bold verdict value: %s",
    (body) => {
      const review = makeVerdictReview(body);

      const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

      expect(result.status).toBe("PENDING");
      expect(result.verdict).toBe("NONE");
    },
  );

  it.each(["## Verdict:", "## Verdict :", "## Verdict"])(
    "preserves a labeled bold blocking value following %s",
    (heading) => {
      const review = makeVerdictReview(`${heading}\n\n**Verdict: BLOCK**`);

      const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

      expect(result.status).toBe("COMPLETED");
      expect(result.verdict).toBe("CHANGES_REQUESTED");
    },
  );

  it("retains the latest qualifying head review when an older revision posts later", () => {
    const blocking = makeVerdictReview("## Verdict: BLOCK");
    const stale = { ...makeVerdictReview("**Verdict: APPROVE**"), commitSha: "a".repeat(40) };

    const result = normalizeDeepSeekReviewer({ headSha, reviews: [blocking, stale] });

    expect(result.status).toBe("COMPLETED");
    expect(result.evaluatedCommitSha).toBe(headSha);
    expect(result.verdict).toBe("CHANGES_REQUESTED");
  });

  it.each(["##", "###"])("finds the actual %s Material Findings heading after prose", (level) => {
    const review = makeVerdictReview(
      `**Verdict: REQUEST CHANGES**\n\nSee the Material Findings below.\n\n${level} Material Findings\n\n* HIGH - Retain this concern.`,
    );

    const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

    expect(
      result.findings.map((finding) => [finding.title, finding.severity, finding.isBlocking]),
    ).toEqual([["HIGH - Retain this concern.", "HIGH", true]]);
  });

  it("preserves blocking findings from a conflicting optional review in policy", () => {
    const review = makeVerdictReview(
      "## Verdict: BLOCK\n\n**Verdict: APPROVE**\n\n## Material Findings\n\n* HIGH - Retain this concern.",
    );
    const reviewer = normalizeDeepSeekReviewer({ headSha, reviews: [review] });
    const snapshot = createReviewSnapshot({
      repository: "owner/repo",
      pullRequestNumber: 190,
      headSha,
      baseSha: "base",
      isDraft: false,
      capturedAt: "2026-11-28T10:16:00Z",
      unresolvedThreadCount: 0,
      blockingDecisionCount: 0,
      checkRuns: {},
      reviewers: { "deepseek-review": reviewer },
    });
    const config = { ...createDefaultConfig(), requiredChecks: [], requiredReviewers: [] };

    const result = evaluatePolicy({
      snapshot,
      config,
      finalSnapshot: { headSha, stateFingerprint: snapshot.stateFingerprint },
      executionErrors: [],
      repositoryRules: [],
      codeEvidenceSatisfied: true,
    });

    expect(reviewer.status).toBe("FAILED");
    expect(
      reviewer.findings.map((finding) => [
        finding.severity,
        finding.isBlocking,
        finding.isResolved,
      ]),
    ).toEqual([["HIGH", true, false]]);
    expect(result.verdict).toBe("FAIL");
  });

  it.each([
    "- Example output:\n  **Verdict: APPROVE**",
    "1. Example output:\n   **Verdict: APPROVE**",
  ])("ignores a verdict continuing a list item: %s", (body) => {
    const review = makeVerdictReview(body);

    const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

    expect(result.status).toBe("PENDING");
    expect(result.verdict).toBe("NONE");
  });

  it("recognizes a top-level verdict after a blank line ends a list paragraph", () => {
    const review = makeVerdictReview("- Example output\n\n**Verdict: APPROVE**");

    const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("APPROVE");
  });

  it("does not consume a list marker as a multiline verdict value", () => {
    const review = makeVerdictReview("## Verdict:\n\n- Example output:\n  **Verdict: APPROVE**");

    const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("COMMENTED");
  });

  it.each([
    [
      "APPROVE",
      [
        ["MEDIUM", false, true],
        ["LOW", false, true],
      ],
    ],
    [
      "APPROVE WITH MINOR FINDINGS",
      [
        ["MEDIUM", false, true],
        ["LOW", false, true],
      ],
    ],
    [
      "REQUEST CHANGES",
      [
        ["MEDIUM", true, false],
        ["LOW", false, false],
      ],
    ],
    [
      "BLOCK",
      [
        ["MEDIUM", true, false],
        ["LOW", false, false],
      ],
    ],
  ] as const)(
    "preserves %s severity and blocking rules for explicitly labeled subsection findings",
    (verdict, expected) => {
      const review = makeSubsectionReview(verdict, "## Missing Verification");

      const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

      expect(result.findings.map((f) => [f.severity, f.isBlocking, f.isResolved])).toEqual(
        expected,
      );
      expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
    },
  );

  it.each([
    ["APPROVE", "MEDIUM", false],
    ["APPROVE WITH MINOR FINDINGS", "LOW", false],
    ["REQUEST CHANGES", "HIGH", true],
    ["BLOCK", "BLOCKER", true],
  ] as const)(
    "falls back to %s verdict defaults for unlabeled subsection and bullet findings",
    (verdict, severity, blocking) => {
      const subsectionReview: GitHubReviewSubmission = {
        ...makeSubsectionReview(verdict, "## Missing Verification"),
        body: [
          `## Verdict: ${verdict}`,
          "",
          "## Material Findings",
          "",
          "### 1. Missing boundary check",
          "Validate user input cleanly.",
          "### 2. Follow up on docs",
          "Document the edge case.",
        ].join("\n"),
        bodyDigest: `unlabeled-sub-${verdict}`,
      };
      const bulletReview: GitHubReviewSubmission = {
        ...makeSubsectionReview(verdict, "## Missing Verification"),
        body: [
          `## Verdict: ${verdict}`,
          "",
          "## Material Findings",
          "",
          "* Missing boundary check",
          "* Follow up on docs",
        ].join("\n"),
        bodyDigest: `unlabeled-bullet-${verdict}`,
      };

      for (const review of [subsectionReview, bulletReview]) {
        const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

        expect(result.findings.map((f) => [f.severity, f.isBlocking, f.isResolved])).toEqual([
          [severity, blocking, !blocking],
          [severity, blocking, !blocking],
        ]);
        expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
      }
    },
  );

  it("extracts explicit severities across delimiters and ignores unlabeled prose words", () => {
    const requestChangesBody = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "### 1. BLOCKER - Missing auth check",
      "Auth bypassed.",
      "### 2. CRITICAL: Secret logged",
      "Token written to stderr.",
      `### 3. HIGH \u2014 Unchecked integer overflow`,
      "Bounds skipped.",
      `### 4. [MEDIUM] \u2013 Missing pagination cap`,
      "Limit omitted.",
      "### 5. **LOW** - Rename internal helper",
      "Minor naming cleanup.",
      "### 6. ADVISORY: Document timeout default",
      "Add note.",
      "### 7. INFO - Confirmed safe fallback",
      "Informational only.",
      "### 8. Low-level socket leak left unguarded",
      "Cleanup omitted on error path.",
      "### 9. High latency under load when retrying",
      "Retry backoff grows unbounded.",
      "### 10. Info disclosure check skipped in mock",
      "Mock helper omits sanitization.",
      "### 11. HIGH severity bug without delimiter",
      "No delimiter after severity token.",
    ].join("\n");

    const requestChanges = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Missing Verification"),
          body: requestChangesBody,
          bodyDigest: "explicit-severities-rc",
        },
      ],
    });

    expect(requestChanges.findings.map((f) => [f.severity, f.isBlocking, f.isResolved])).toEqual([
      ["BLOCKER", true, false],
      ["BLOCKER", true, false],
      ["HIGH", true, false],
      ["MEDIUM", true, false],
      ["LOW", false, false],
      ["ADVISORY", false, false],
      ["ADVISORY", false, false],
      ["HIGH", true, false],
      ["HIGH", true, false],
      ["HIGH", true, false],
      ["HIGH", true, false],
    ]);

    const blockReview = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("BLOCK", "## Missing Verification"),
          body: [
            "## Verdict: BLOCK",
            "",
            "## Material Findings",
            "",
            "* High latency under load when retrying",
            "* Info disclosure check skipped in mock",
          ].join("\n"),
          bodyDigest: "explicit-severities-block",
        },
      ],
    });

    expect(blockReview.findings.map((f) => [f.severity, f.isBlocking, f.isResolved])).toEqual([
      ["BLOCKER", true, false],
      ["BLOCKER", true, false],
    ]);

    const minorApproval = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("APPROVE WITH MINOR FINDINGS", "## Missing Verification"),
          body: [
            "## Verdict: APPROVE WITH MINOR FINDINGS",
            "",
            "## Material Findings",
            "",
            "* High latency under load when retrying",
            "* Info disclosure check skipped in mock",
            "* MEDIUM - Non-blocking minor refactor",
          ].join("\n"),
          bodyDigest: "explicit-severities-minor",
        },
      ],
    });

    expect(minorApproval.findings.map((f) => [f.severity, f.isBlocking, f.isResolved])).toEqual([
      ["LOW", false, true],
      ["LOW", false, true],
      ["MEDIUM", false, true],
    ]);
  });

  it.each(["**LOW:**", "**LOW**:"])("preserves the bold %s severity label", (label) => {
    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Missing Verification"),
          body: `## Verdict: REQUEST CHANGES\n\n## Material Findings\n\n- ${label} Clarify error wording`,
        },
      ],
    });

    expect(
      result.findings.map((finding) => [finding.severity, finding.isBlocking, finding.isResolved]),
    ).toEqual([["LOW", false, false]]);
  });

  it.each([" ", "\u00a0", "\u3000"])("handles long %j prefixes and Unicode titles", (spacing) => {
    const body = readFileSync(
      new URL("../fixtures/deepseek/whitespace-heading.md", import.meta.url),
      "utf8",
    ).replace("{{spacing}}", spacing.repeat(30_000));
    const review = {
      ...makeSubsectionReview("REQUEST CHANGES", "## Missing Verification"),
      body,
    };

    const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

    expect(result.findings.map((finding) => finding.title)).toEqual([
      "Retain the finding\u2028and its detail",
    ]);
  });

  it.each(["## Unverified Assumptions", "### Unverified Assumptions", "### Missing Verification"])(
    "extracts subsection findings and stops at %s",
    (boundary) => {
      const review = makeSubsectionReview("REQUEST CHANGES", boundary);

      const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

      expect(result.findings.map((f) => f.title)).toEqual([
        "MEDIUM - Missing boundary guard",
        "LOW - Clarify the diagnostic",
      ]);
      expect(result.findings.map((f) => f.description)).toEqual([
        "MEDIUM - Missing boundary guard\nThe input crosses a trust boundary without validation.\n#### Verification detail\n- Reject malformed input.\n- Preserve the error result.",
        "LOW - Clarify the diagnostic\nDescribe the rejected input without exposing its value.",
      ]);
      expect(result.findings.map((f) => [f.severity, f.isBlocking, f.isResolved])).toEqual([
        ["MEDIUM", true, false],
        ["LOW", false, false],
      ]);
    },
  );

  it("preserves fenced headings, indentation, and fenced dividers while stripping standalone dividers", () => {
    const body = readFileSync(
      new URL("../fixtures/deepseek/fenced-findings.md", import.meta.url),
      "utf8",
    );
    const review = {
      ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
      body,
      bodyDigest: "fenced-findings",
    };

    const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

    expect(result.findings.map((f) => f.title)).toEqual([
      "HIGH - Preserve fenced headings and indentation",
      "MEDIUM - Retain indented lines outside fences",
    ]);
    expect(result.findings.map((f) => f.description)).toEqual([
      [
        "HIGH - Preserve fenced headings and indentation",
        "Example showing headings and dividers inside a fenced block:",
        "```text",
        "## Example Section",
        "",
        "### 2. Not a real finding",
        "",
        "  if (ready) {",
        "    return true;",
        "  }",
        "---",
        "```",
      ].join("\n"),
      [
        "MEDIUM - Retain indented lines outside fences",
        "Keep the indented example:",
        "    const guarded = true;",
      ].join("\n"),
    ]);
  });

  it("tracks CommonMark tilde fences and ignores shorter closing fences and outside dividers", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "### 1. First finding with tilde fence",
      "~~~~markdown",
      "## Heading inside tilde fence",
      "~~~",
      "### 2. Not a second finding",
      "~~~~",
      "   * * *",
      "___",
      "### 2. Real second finding",
      "Detail after tilde fence.",
      "## Missing Verification",
      "Ignored trailing section.",
    ].join("\n");

    const review = {
      ...makeSubsectionReview("REQUEST CHANGES", "## Missing Verification"),
      body,
      bodyDigest: "tilde-fence",
    };

    const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

    expect(result.findings.map((f) => f.title)).toEqual([
      "First finding with tilde fence",
      "Real second finding",
    ]);
    expect(result.findings[0]?.description).toBe(
      [
        "First finding with tilde fence",
        "~~~~markdown",
        "## Heading inside tilde fence",
        "~~~",
        "### 2. Not a second finding",
        "~~~~",
      ].join("\n"),
    );
    expect(result.findings[1]?.description).toBe(
      ["Real second finding", "Detail after tilde fence."].join("\n"),
    );
  });

  it("keeps unclosed fenced blocks within the active finding until EOF", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "### 1. Finding with unclosed fence",
      "   ```ts",
      "## Unverified Assumptions",
      "### 2. Should stay inside fence",
      "    const nested = 1;",
      "---",
      "",
    ].join("\n");

    const review = {
      ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
      body,
      bodyDigest: "unclosed-fence",
    };

    const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.title).toBe("Finding with unclosed fence");
    expect(result.findings[0]?.description).toBe(
      [
        "Finding with unclosed fence",
        "   ```ts",
        "## Unverified Assumptions",
        "### 2. Should stay inside fence",
        "    const nested = 1;",
        "---",
      ].join("\n"),
    );
  });

  it("does not treat inline backtick spans as fences and strips CR with CRLF input", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "### 1. Inline triple-backtick span",
      "```inline```",
      "  indented continuation",
      "### 2. Next finding after CRLF fence",
      "```ts",
      "  const ok = true;",
      "```",
    ].join("\r\n");

    const review = {
      ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
      body,
      bodyDigest: "inline-backtick-crlf",
    };

    const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

    expect(result.findings.map((f) => f.title)).toEqual([
      "Inline triple-backtick span",
      "Next finding after CRLF fence",
    ]);
    expect(result.findings[0]?.description).toBe(
      ["Inline triple-backtick span", "```inline```", "  indented continuation"].join("\n"),
    );
    expect(result.findings[1]?.description).toBe(
      ["Next finding after CRLF fence", "```ts", "  const ok = true;", "```"].join("\n"),
    );
  });

  it("exports adapter object matching ReviewerNormalizer interface", () => {
    expect(deepSeekNormalizer.reviewerId).toBe("deepseek-review");
    expect(deepSeekNormalizer.reviewerName).toBe("DeepSeek Review");
    const result = deepSeekNormalizer.normalize({ headSha });
    expect(result.status).toBe("PENDING");
  });

  it("returns PENDING when DeepSeek review is missing", () => {
    const result = normalizeDeepSeekReviewer({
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
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it("selects the latest review submission when multiple reviews exist", () => {
    const olderSha = "1111111111111111111111111111111111111111";
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 501,
        reviewerLogin: "github-actions[bot]",
        state: "COMMENTED",
        commitSha: olderSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `## Verdict: APPROVE

### Material Findings
None.`,
        bodyDigest: "d1",
      },
      {
        id: 502,
        reviewerLogin: "github-actions[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T11:00:00Z",
        body: `## Verdict: BLOCK

### Material Findings
* Critical issue.`,
        bodyDigest: "d2",
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.isFresh).toBe(true);
    expect(result.verdict).toBe("CHANGES_REQUESTED");
    expect(result.findings[0]?.severity).toBe("BLOCKER");
  });

  it("marks reviewer as STALE when review was generated against older commit", () => {
    const olderSha = "1111111111111111111111111111111111111111";
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 501,
        reviewerLogin: "github-actions[bot]",
        state: "COMMENTED",
        commitSha: olderSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `## Verdict: APPROVE

### Material Findings
None.`,
        bodyDigest: "d1",
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("STALE");
    expect(result.isFresh).toBe(false);
    expect(result.evaluatedCommitSha).toBe(olderSha);
    expect(result.verdict).toBe("NONE");
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it("parses APPROVE WITH MINOR FINDINGS with advisory findings", () => {
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 502,
        reviewerLogin: "github-actions[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `## Verdict: APPROVE WITH MINOR FINDINGS

### Material Findings
* Minor typo in documentation comment.
* Consider adding unit test for empty slice.

### Unverified Assumptions
* Assumes Redis connection is always available.`,
        bodyDigest: "d2",
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.isFresh).toBe(true);
    expect(result.verdict).toBe("APPROVE");
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0]?.severity).toBe("LOW");
    expect(result.findings[0]?.isBlocking).toBe(false);
    expect(result.findings[0]?.title).toBe("Minor typo in documentation comment.");
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it("parses REQUEST CHANGES with blocking findings", () => {
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 503,
        reviewerLogin: "github-actions[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `## Verdict: REQUEST CHANGES

### Material Findings
* Unauthenticated admin route exposed without role check.`,
        bodyDigest: "d3",
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.isFresh).toBe(true);
    expect(result.verdict).toBe("CHANGES_REQUESTED");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.severity).toBe("HIGH");
    expect(result.findings[0]?.isBlocking).toBe(true);
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it("parses multiline Verdict headings without a colon", () => {
    const requestChanges = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 510,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-10-01T10:00:00Z",
          body: `## Verdict

**REQUEST CHANGES**

### Material Findings
* Missing boundary guard.`,
          bodyDigest: "d10",
        },
      ],
    });

    expect(requestChanges.status).toBe("COMPLETED");
    expect(requestChanges.isFresh).toBe(true);
    expect(requestChanges.verdict).toBe("CHANGES_REQUESTED");
    expect(requestChanges.findings).toHaveLength(1);
    expect(requestChanges.findings[0]?.isBlocking).toBe(true);

    const approveMinor = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 511,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-10-01T10:01:00Z",
          body: `## Verdict:

**APPROVE WITH MINOR FINDINGS**`,
          bodyDigest: "d11",
        },
      ],
    });

    expect(approveMinor.status).toBe("COMPLETED");
    expect(approveMinor.verdict).toBe("APPROVE");
    expect(approveMinor.findings).toHaveLength(0);

    const singleLineNoColon = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 512,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-10-01T10:02:00Z",
          body: "## Verdict **BLOCK**\n\n### Material Findings\n* Critical finding.",
          bodyDigest: "d12",
        },
      ],
    });

    expect(singleLineNoColon.status).toBe("COMPLETED");
    expect(singleLineNoColon.verdict).toBe("CHANGES_REQUESTED");
    expect(singleLineNoColon.findings[0]?.severity).toBe("BLOCKER");

    const headingWithoutValue = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 509,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-10-01T09:59:00Z",
          body: "## Verdict: BLOCK\n\n### Material Findings\n* Existing blocker.",
          bodyDigest: "d09",
        },
        {
          id: 513,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-10-01T10:03:00Z",
          body: "## Verdict\n",
          bodyDigest: "d13",
        },
      ],
    });

    expect(headingWithoutValue.status).toBe("COMPLETED");
    expect(headingWithoutValue.verdict).toBe("CHANGES_REQUESTED");
    expect(headingWithoutValue.findings[0]?.severity).toBe("BLOCKER");

    const headingFollowedByProse = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 514,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-10-01T10:04:00Z",
          body: "## Verdict\n\nSee inline comments.",
          bodyDigest: "d14",
        },
      ],
    });

    expect(headingFollowedByProse.status).toBe("PENDING");
    expect(headingFollowedByProse.verdict).toBe("NONE");

    const unrelatedHeading = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 515,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-10-01T10:05:00Z",
          body: "## Verdict History\n\nPrevious note.",
          bodyDigest: "d15",
        },
      ],
    });

    expect(unrelatedHeading.status).toBe("PENDING");
    expect(unrelatedHeading.verdict).toBe("NONE");

    const prefixWordHeading = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 516,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-10-01T10:06:00Z",
          body: "## Verdict **BLOCKING ISSUES**\n\nGeneral commentary.",
          bodyDigest: "d16",
        },
      ],
    });

    expect(prefixWordHeading.status).toBe("PENDING");
    expect(prefixWordHeading.verdict).toBe("NONE");

    const proseAfterHeadingWithKeywords = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 517,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-10-01T10:07:00Z",
          body: "## Verdict\n\nPlease do not block this PR; see request changes notes below.",
          bodyDigest: "d17",
        },
      ],
    });

    expect(proseAfterHeadingWithKeywords.status).toBe("PENDING");
    expect(proseAfterHeadingWithKeywords.verdict).toBe("NONE");

    const underscoreEmphasisVerdicts = [
      { body: "## Verdict __BLOCK__", expectedVerdict: "CHANGES_REQUESTED" },
      { body: "## Verdict __REQUEST_CHANGES__", expectedVerdict: "CHANGES_REQUESTED" },
      { body: "## Verdict __APPROVE__", expectedVerdict: "APPROVE" },
    ] as const;

    for (const [offset, testCase] of underscoreEmphasisVerdicts.entries()) {
      const underscoreResult = normalizeDeepSeekReviewer({
        headSha,
        reviews: [
          {
            id: 520 + offset,
            reviewerLogin: "github-actions[bot]",
            state: "COMMENTED",
            commitSha: headSha,
            submittedAt: "2026-10-01T10:10:00Z",
            body: testCase.body,
            bodyDigest: `d20-${offset}`,
          },
        ],
      });

      expect(underscoreResult.status).toBe("COMPLETED");
      expect(underscoreResult.verdict).toBe(testCase.expectedVerdict);
    }

    const verdictHistoryBeforeVerdict = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 525,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-10-01T10:11:00Z",
          body: `## Verdict History

Previous note.

## Verdict: REQUEST CHANGES

### Material Findings
* Handle history headings.`,
          bodyDigest: "d25",
        },
      ],
    });

    expect(verdictHistoryBeforeVerdict.status).toBe("COMPLETED");
    expect(verdictHistoryBeforeVerdict.verdict).toBe("CHANGES_REQUESTED");
    expect(verdictHistoryBeforeVerdict.findings).toHaveLength(1);

    const colonHeadingFollowedBySubheading = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 526,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-10-01T10:12:00Z",
          body: "## Verdict:\n\n### BLOCK",
          bodyDigest: "d26",
        },
      ],
    });

    expect(colonHeadingFollowedBySubheading.status).toBe("COMPLETED");
    expect(colonHeadingFollowedBySubheading.verdict).toBe("COMMENTED");

    const singleLineRequestChanges = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 518,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-10-01T10:08:00Z",
          body: "## Verdict **REQUEST CHANGES**\r\n\r\n### Material Findings\r\n* Fix guard.",
          bodyDigest: "d18",
        },
      ],
    });

    expect(singleLineRequestChanges.status).toBe("COMPLETED");
    expect(singleLineRequestChanges.verdict).toBe("CHANGES_REQUESTED");

    const crlfMultilineBlock = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 519,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-10-01T10:09:00Z",
          body: "## Verdict:\r\n\r\n**BLOCK**\r\n\r\n### Material Findings\r\n* Unsafe boundary.",
          bodyDigest: "d19",
        },
      ],
    });

    expect(crlfMultilineBlock.status).toBe("COMPLETED");
    expect(crlfMultilineBlock.verdict).toBe("CHANGES_REQUESTED");
    expect(crlfMultilineBlock.findings[0]?.severity).toBe("BLOCKER");
  });

  it("parses BLOCK verdict with BLOCKER severity", () => {
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 504,
        reviewerLogin: "github-actions[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `## Verdict: BLOCK

### Material Findings
* Critical secret key committed in plain text.`,
        bodyDigest: "d4",
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.isFresh).toBe(true);
    expect(result.verdict).toBe("CHANGES_REQUESTED");
    expect(result.findings[0]?.severity).toBe("BLOCKER");
    expect(result.findings[0]?.isBlocking).toBe(true);
  });

  it("returns COMMENTED when verdict heading is unrecognized", () => {
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 505,
        reviewerLogin: "github-actions[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `## Verdict: UNRECOGNIZED_STATUS

General commentary.`,
        bodyDigest: "d5",
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("COMMENTED");
  });

  it("handles Material Findings section with 'None.' smoothly", () => {
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 506,
        reviewerLogin: "github-actions[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `## Verdict: APPROVE

### Material Findings
None.`,
        bodyDigest: "d6",
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("APPROVE");
    expect(result.findings).toHaveLength(0);
  });

  it("ignores review submissions from untrusted authors", () => {
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 507,
        reviewerLogin: "untrusted-contributor",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `## Verdict: APPROVE

### Material Findings
None.`,
        bodyDigest: "d7",
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("PENDING");
    expect(result.verdict).toBe("NONE");
    expect(result.isFresh).toBe(false);
  });

  it("prioritizes BLOCK over APPROVE when heading contains both words", () => {
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 508,
        reviewerLogin: "github-actions[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `## Verdict: BLOCK (do not approve)

### Material Findings
* Blocking issue found.`,
        bodyDigest: "d8",
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("CHANGES_REQUESTED");
  });

  it("does not treat 'APPROVE (no blocking issues)' as a BLOCK verdict", () => {
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 509,
        reviewerLogin: "github-actions[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: `## Verdict: APPROVE (no blocking issues)

### Material Findings
None.`,
        bodyDigest: "d9",
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns: [],
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("APPROVE");
    expect(result.findings).toHaveLength(0);
  });

  it.each<NonNullable<GitHubCheckRun["conclusion"]>>(["skipped", "neutral", "success"])(
    "classifies a completed %s check run on head SHA without a review as SKIPPED instead of PENDING unknown",
    (conclusion) => {
      const checkRuns: GitHubCheckRun[] = [
        {
          id: 133062762464,
          name: "runner / deepseek-review",
          status: "completed",
          conclusion,
          commitSha: headSha,
          startedAt: "2026-11-16T02:58:36Z",
          completedAt: "2026-11-16T02:58:38Z",
          detailsUrl: null,
          output: { title: null, summary: null, text: null },
        },
      ];

      const result = normalizeDeepSeekReviewer({
        headSha,
        checkRuns,
        reviewThreads: [],
        reviews: [],
        conversationComments: [],
      });

      expect(result.status).toBe("SKIPPED");
      expect(result.isFresh).toBe(true);
      expect(result.evaluatedCommitSha).toBe(headSha);
      expect(result.verdict).toBe("NONE");
      expect(result.checkRunConclusion).toBe(conclusion);
      expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
    },
  );

  it("classifies an in_progress check run on head SHA as PENDING with head SHA bound", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 133062762465,
        name: "runner / deepseek-review",
        status: "in_progress",
        conclusion: null,
        commitSha: headSha,
        startedAt: "2026-11-16T02:58:36Z",
        completedAt: null,
        detailsUrl: null,
        output: { title: null, summary: null, text: null },
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews: [],
      conversationComments: [],
    });

    expect(result.status).toBe("PENDING");
    expect(result.isFresh).toBe(true);
    expect(result.evaluatedCommitSha).toBe(headSha);
    expect(result.verdict).toBe("NONE");
  });

  it("classifies a failing DeepSeek check run on head SHA without a review as FAILED", () => {
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 133062762466,
        name: "runner / deepseek-review",
        status: "completed",
        conclusion: "failure",
        commitSha: headSha,
        startedAt: "2026-11-16T02:58:36Z",
        completedAt: "2026-11-16T02:58:38Z",
        detailsUrl: null,
        output: { title: null, summary: null, text: null },
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews: [],
      conversationComments: [],
    });

    expect(result.status).toBe("FAILED");
    expect(result.isFresh).toBe(true);
    expect(result.evaluatedCommitSha).toBe(headSha);
    expect(result.verdict).toBe("NONE");
    expect(result.checkRunConclusion).toBe("failure");
  });

  it("marks an older commit check run without a fresh review as STALE", () => {
    const olderSha = "1111111111111111111111111111111111111111";
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 133062762467,
        name: "runner / deepseek-review",
        status: "completed",
        conclusion: "skipped",
        commitSha: olderSha,
        startedAt: "2026-11-16T02:58:36Z",
        completedAt: "2026-11-16T02:58:38Z",
        detailsUrl: null,
        output: { title: null, summary: null, text: null },
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews: [],
      conversationComments: [],
    });

    expect(result.status).toBe("STALE");
    expect(result.isFresh).toBe(false);
    expect(result.evaluatedCommitSha).toBe(olderSha);
    expect(result.verdict).toBe("NONE");
  });

  it("prefers fresh skipped check run over an older commit review", () => {
    const olderSha = "1111111111111111111111111111111111111111";
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 510,
        reviewerLogin: "github-actions[bot]",
        state: "COMMENTED",
        commitSha: olderSha,
        submittedAt: "2026-10-01T10:00:00Z",
        body: "## Verdict: APPROVE\n\n### Material Findings\nNone.",
        bodyDigest: "d10",
      },
    ];
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 133062762468,
        name: "runner / deepseek-review",
        status: "completed",
        conclusion: "skipped",
        commitSha: headSha,
        startedAt: "2026-11-16T02:58:36Z",
        completedAt: "2026-11-16T02:58:38Z",
        detailsUrl: null,
        output: { title: null, summary: null, text: null },
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("SKIPPED");
    expect(result.isFresh).toBe(true);
    expect(result.evaluatedCommitSha).toBe(headSha);
    expect(result.verdict).toBe("NONE");
  });

  it("keeps LOW and ADVISORY findings open under REQUEST CHANGES for downstream policy thresholds", () => {
    const reviewer = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Missing Verification"),
          body: [
            "## Verdict: REQUEST CHANGES",
            "",
            "## Material Findings",
            "",
            "* [LOW] Clarify error message wording",
            "* [ADVISORY] Consider documenting default timeout",
          ].join("\n"),
          bodyDigest: "policy-is-resolved-contract",
        },
      ],
    });

    const snapshot = createReviewSnapshot({
      repository: "owner/repo",
      pullRequestNumber: 189,
      headSha,
      baseSha: "base",
      isDraft: false,
      capturedAt: "2026-11-27T00:00:00Z",
      unresolvedThreadCount: 0,
      blockingDecisionCount: 0,
      checkRuns: {},
      reviewers: { "deepseek-review": reviewer },
    });
    const baseConfig = createDefaultConfig();
    const defaultConfig = {
      ...baseConfig,
      requiredReviewers: ["deepseek-review"],
      allowAdvisoryExemptions: true,
    };
    const finalSnapshot = { headSha, stateFingerprint: snapshot.stateFingerprint };

    const defaultEvaluation = evaluatePolicy({
      snapshot,
      config: defaultConfig,
      finalSnapshot,
      executionErrors: [],
      repositoryRules: [],
      codeEvidenceSatisfied: true,
    });
    const lowThresholdEvaluation = evaluatePolicy({
      snapshot,
      config: defaultConfig,
      finalSnapshot,
      executionErrors: [],
      repositoryRules: [],
      codeEvidenceSatisfied: true,
      blockingSeverityThreshold: "LOW",
    });
    const strictAdvisoryEvaluation = evaluatePolicy({
      snapshot,
      config: { ...defaultConfig, allowAdvisoryExemptions: false },
      finalSnapshot,
      executionErrors: [],
      repositoryRules: [],
      codeEvidenceSatisfied: true,
    });

    expect(defaultEvaluation.reasons.filter((r) => r.condition === 3)).toEqual([]);
    expect(defaultEvaluation.reasons.filter((r) => r.condition === 4)).toEqual([
      { condition: 4, outcome: "FAIL", code: "CHANGES_REQUESTED", subject: "deepseek-review" },
    ]);
    expect(lowThresholdEvaluation.reasons.filter((r) => r.condition === 3)).toEqual([
      { condition: 3, outcome: "FAIL", code: "UNRESOLVED_FINDING", subject: "deepseek_finding_1" },
    ]);
    expect(strictAdvisoryEvaluation.reasons.filter((r) => r.condition === 3)).toEqual([
      { condition: 3, outcome: "FAIL", code: "UNRESOLVED_FINDING", subject: "deepseek_finding_1" },
      { condition: 3, outcome: "FAIL", code: "UNRESOLVED_FINDING", subject: "deepseek_finding_2" },
    ]);
  });

  it("replays sanitized bold-verdict fixture with succeeding check run as CHANGES_REQUESTED", () => {
    const body = readFileSync(
      new URL("../fixtures/deepseek/bold-verdict.md", import.meta.url),
      "utf8",
    );
    const checkRuns: GitHubCheckRun[] = [
      {
        id: 133062762501,
        name: "runner / deepseek-review",
        status: "completed",
        conclusion: "success",
        commitSha: headSha,
        startedAt: "2026-11-28T10:00:00Z",
        completedAt: "2026-11-28T10:01:00Z",
        detailsUrl: null,
        output: { title: null, summary: null, text: null },
      },
    ];
    const reviews: GitHubReviewSubmission[] = [
      {
        id: 701,
        reviewerLogin: "github-actions[bot]",
        state: "COMMENTED",
        commitSha: headSha,
        submittedAt: "2026-11-28T10:00:50Z",
        body,
        bodyDigest: "bold-verdict-fixture",
      },
    ];

    const result = normalizeDeepSeekReviewer({
      headSha,
      checkRuns,
      reviewThreads: [],
      reviews,
      conversationComments: [],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.isFresh).toBe(true);
    expect(result.evaluatedCommitSha).toBe(headSha);
    expect(result.verdict).toBe("CHANGES_REQUESTED");
    expect(result.checkRunConclusion).toBe("success");
    expect(result.findings.map((f) => [f.severity, f.isBlocking, f.isResolved])).toEqual([
      ["HIGH", true, false],
      ["MEDIUM", true, false],
      ["LOW", false, false],
      ["ADVISORY", false, false],
    ]);
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it.each([
    ["**Verdict: APPROVE**", "APPROVE"],
    ["**Verdict:** APPROVE WITH MINOR FINDINGS", "APPROVE"],
    ["**Verdict**: BLOCK", "CHANGES_REQUESTED"],
    ["__Verdict: REQUEST_CHANGES__", "CHANGES_REQUESTED"],
    ["__Verdict:__ APPROVE", "APPROVE"],
    ["__Verdict__: APPROVE", "APPROVE"],
  ] as const)("recognizes standalone bold verdict format %s", (verdictLine, expectedVerdict) => {
    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 702,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-11-28T10:05:00Z",
          body: `${verdictLine}\n\n## Material Findings\n\nNone.`,
          bodyDigest: `bold-${verdictLine}`,
        },
      ],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.isFresh).toBe(true);
    expect(result.verdict).toBe(expectedVerdict);
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it("recognizes standalone bold verdict after a blockquote separated by a thematic break", () => {
    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          id: 707,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-11-28T10:06:00Z",
          body: "> Quoted note\n---\n**Verdict: APPROVE**\n\n## Material Findings\n\nNone.",
          bodyDigest: "bold-after-hr",
        },
      ],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("APPROVE");
  });

  it.each([
    [
      "backtick code fence",
      ["Summary of parser rules.", "", "```markdown", "**Verdict: APPROVE**", "```"].join("\n"),
    ],
    [
      "tilde code fence",
      ["Summary of parser rules.", "", "~~~~markdown", "**Verdict: APPROVE**", "~~~~"].join("\n"),
    ],
    ["blockquote", "> **Verdict: APPROVE**\n\nQuoted example only."],
    [
      "lazy blockquote continuation",
      ["> Example output:", "**Verdict: APPROVE**", "", "Summary without top-level verdict."].join(
        "\n",
      ),
    ],
    ["inline prose", "Note **Verdict: APPROVE** here in a paragraph."],
    ["indented code block", "    **Verdict: APPROVE**"],
    ["empty bold label", "**Verdict:**"],
    ["trailing prose sentence", "**Verdict: Approve if tests pass**"],
  ] as const)(
    "ignores non-standalone bold verdict inside %s and falls back to check run",
    (_label, body) => {
      const checkRuns: GitHubCheckRun[] = [
        {
          id: 133062762502,
          name: "runner / deepseek-review",
          status: "completed",
          conclusion: "success",
          commitSha: headSha,
          startedAt: "2026-11-28T10:10:00Z",
          completedAt: "2026-11-28T10:11:00Z",
          detailsUrl: null,
          output: { title: null, summary: null, text: null },
        },
      ];

      const result = normalizeDeepSeekReviewer({
        headSha,
        checkRuns,
        reviews: [
          {
            id: 703,
            reviewerLogin: "github-actions[bot]",
            state: "COMMENTED",
            commitSha: headSha,
            submittedAt: "2026-11-28T10:10:50Z",
            body,
            bodyDigest: "bold-negative-control",
          },
        ],
      });

      expect(result.status).toBe("SKIPPED");
      expect(result.isFresh).toBe(true);
      expect(result.evaluatedCommitSha).toBe(headSha);
      expect(result.verdict).toBe("NONE");
      expect(result.findings).toEqual([]);
      expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
    },
  );

  it.each([
    ["two bold verdicts", "**Verdict: APPROVE**\n\n**Verdict: REQUEST CHANGES**"],
    ["heading and bold verdict", "## Verdict: APPROVE\n\n**Verdict: BLOCK**"],
  ] as const)(
    "fails closed when review body has conflicting verdicts (%s) even after an earlier approval",
    (_label, conflictingBody) => {
      const checkRuns: GitHubCheckRun[] = [
        {
          id: 133062762503,
          name: "runner / deepseek-review",
          status: "completed",
          conclusion: "success",
          commitSha: headSha,
          startedAt: "2026-11-28T10:15:00Z",
          completedAt: "2026-11-28T10:16:00Z",
          detailsUrl: null,
          output: { title: null, summary: null, text: null },
        },
      ];
      const reviews: GitHubReviewSubmission[] = [
        {
          id: 704,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-11-28T10:14:00Z",
          body: "**Verdict: APPROVE**\n\n## Material Findings\nNone.",
          bodyDigest: "earlier-approve",
        },
        {
          id: 705,
          reviewerLogin: "github-actions[bot]",
          state: "COMMENTED",
          commitSha: headSha,
          submittedAt: "2026-11-28T10:15:50Z",
          body: `${conflictingBody}\n\n## Material Findings\n* Ambiguous finding.`,
          bodyDigest: "conflicting-verdicts",
        },
      ];

      const reviewer = normalizeDeepSeekReviewer({
        headSha,
        checkRuns,
        reviews,
      });

      expect(reviewer.status).toBe("FAILED");
      expect(reviewer.evaluatedCommitSha).toBe(headSha);
      expect(reviewer.isFresh).toBe(true);
      expect(reviewer.verdict).toBe("NONE");
      expect(reviewer.findings).toEqual([
        {
          id: "deepseek_finding_1",
          reviewerId: "deepseek-review",
          title: "Ambiguous finding.",
          description: "Ambiguous finding.",
          severity: "BLOCKER",
          isBlocking: true,
          isResolved: false,
        },
      ]);
      expect(reviewer.checkRunConclusion).toBe("success");
      expect(ReviewerExecutionRecordSchema.safeParse(reviewer).success).toBe(true);

      const snapshot = createReviewSnapshot({
        repository: "owner/repo",
        pullRequestNumber: 190,
        headSha,
        baseSha: "base",
        isDraft: false,
        capturedAt: "2026-11-28T10:16:00Z",
        unresolvedThreadCount: 0,
        blockingDecisionCount: 0,
        checkRuns: {},
        reviewers: { "deepseek-review": reviewer },
      });
      const baseConfig = createDefaultConfig();
      const evaluation = evaluatePolicy({
        snapshot,
        config: {
          ...baseConfig,
          requiredReviewers: ["deepseek-review"],
        },
        finalSnapshot: { headSha, stateFingerprint: snapshot.stateFingerprint },
        executionErrors: [],
        repositoryRules: [],
        codeEvidenceSatisfied: true,
      });

      expect(evaluation.verdict).toBe("ERROR");
      expect(evaluation.verdict).not.toBe("PASS");
      expect(evaluation.reasons).toContainEqual({
        condition: 2,
        outcome: "ERROR",
        code: "REVIEWER_EXECUTION_FAILED",
        subject: "deepseek-review",
      });
    },
  );

  it("treats stale bold-verdict review on older commit SHA as STALE without check run and SKIPPED with succeeding head check run", () => {
    const olderSha = "1111111111111111111111111111111111111111";
    const staleReviews: GitHubReviewSubmission[] = [
      {
        id: 706,
        reviewerLogin: "github-actions[bot]",
        state: "COMMENTED",
        commitSha: olderSha,
        submittedAt: "2026-11-28T09:00:00Z",
        body: "**Verdict: APPROVE**\n\n## Material Findings\nNone.",
        bodyDigest: "stale-bold-review",
      },
    ];

    const withoutCheckRun = normalizeDeepSeekReviewer({
      headSha,
      reviews: staleReviews,
    });

    expect(withoutCheckRun.status).toBe("STALE");
    expect(withoutCheckRun.isFresh).toBe(false);
    expect(withoutCheckRun.evaluatedCommitSha).toBe(olderSha);
    expect(withoutCheckRun.verdict).toBe("NONE");
    expect(ReviewerExecutionRecordSchema.safeParse(withoutCheckRun).success).toBe(true);

    const withHeadCheckRun = normalizeDeepSeekReviewer({
      headSha,
      reviews: staleReviews,
      checkRuns: [
        {
          id: 133062762504,
          name: "runner / deepseek-review",
          status: "completed",
          conclusion: "success",
          commitSha: headSha,
          startedAt: "2026-11-28T10:20:00Z",
          completedAt: "2026-11-28T10:21:00Z",
          detailsUrl: null,
          output: { title: null, summary: null, text: null },
        },
      ],
    });

    expect(withHeadCheckRun.status).toBe("SKIPPED");
    expect(withHeadCheckRun.isFresh).toBe(true);
    expect(withHeadCheckRun.evaluatedCommitSha).toBe(headSha);
    expect(withHeadCheckRun.verdict).toBe("NONE");
    expect(ReviewerExecutionRecordSchema.safeParse(withHeadCheckRun).success).toBe(true);
  });

  function makeNestedBulletReview(verdict: string): GitHubReviewSubmission {
    const body = readFileSync(
      new URL("../fixtures/deepseek/nested-bullet-findings.md", import.meta.url),
      "utf8",
    ).replace("{{verdict}}", verdict);
    return {
      id: 616,
      reviewerLogin: "github-actions[bot]",
      state: "COMMENTED",
      commitSha: headSha,
      submittedAt: "2026-12-03T00:00:00Z",
      body,
      bodyDigest: "nested-bullets",
    };
  }

  it("keeps nested evidence bullets attached to their four parent findings", () => {
    const review = makeNestedBulletReview("REQUEST CHANGES");

    const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("CHANGES_REQUESTED");
    expect(result.findings).toHaveLength(4);
    expect(result.findings.map((finding) => finding.id)).toEqual([
      "deepseek_finding_1",
      "deepseek_finding_2",
      "deepseek_finding_3",
      "deepseek_finding_4",
    ]);
    expect(result.findings.map((finding) => finding.title)).toEqual([
      "**HIGH**: Group accounting skips failed members when another reviewer meets quorum.",
      "**MEDIUM**: Group exemptions are merged into strict exempted reviewer IDs without documenting downstream effects.",
      "**MEDIUM**: Short retry delays preempt explicit multi-day window indicators in rate-limit classification.",
      "**LOW**: Comment timestamps are discarded whenever the paired check timestamp is unavailable.",
    ]);
    expect(
      result.findings.map((finding) => [finding.severity, finding.isBlocking, finding.isResolved]),
    ).toEqual([
      ["HIGH", true, false],
      ["MEDIUM", true, false],
      ["MEDIUM", true, false],
      ["LOW", false, false],
    ]);
    expect(result.findings[0]?.description).toBe(
      [
        "**HIGH**: Group accounting skips failed members when another reviewer meets quorum.",
        "  - **Evidence (diff):** In evaluator group checks, failed reviewers skip capacity tracking unless remaining members fall short of quorum.",
        "  - **Failure scenario:** A failing member stays silent while a stale-free sibling meets quorum, then disappears into PENDING later.",
        "  - **Smallest robust fix:** Always record group execution failures separately from the ERROR escalation gate.",
      ].join("\n"),
    );
    for (const finding of result.findings) {
      expect(finding.description).toContain("**Evidence (diff):**");
      expect(finding.description).toContain("**Failure scenario:**");
      expect(finding.description).toContain("**Smallest robust fix:**");
      expect(finding.description).not.toContain("Outside material findings assumption");
    }
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it.each([
    ["APPROVE", "MEDIUM", false],
    ["APPROVE WITH MINOR FINDINGS", "LOW", false],
    ["REQUEST CHANGES", "HIGH", true],
    ["BLOCK", "BLOCKER", true],
  ] as const)(
    "preserves %s severity rules when nested evidence is present",
    (verdict, defaultSeverity, blockingVerdict) => {
      const review = makeNestedBulletReview(verdict);

      const result = normalizeDeepSeekReviewer({ headSha, reviews: [review] });

      expect(result.findings).toHaveLength(4);
      expect(result.findings.map((f) => [f.severity, f.isBlocking, f.isResolved])).toEqual([
        ["HIGH", blockingVerdict, !blockingVerdict],
        ["MEDIUM", blockingVerdict, !blockingVerdict],
        ["MEDIUM", blockingVerdict, !blockingVerdict],
        ["LOW", false, !blockingVerdict],
      ]);
      expect(defaultSeverity).toBeDefined();
    },
  );

  it("keeps multi-level space and tab nesting attached while splitting mixed-marker siblings", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "- First sibling finding",
      "  - Two-space evidence",
      "    - Four-space detail",
      "\t- Tab-indented detail",
      "* Second sibling with asterisk",
      "",
      "• Third sibling with unicode bullet after blank line",
      "  * Nested asterisk under third sibling",
      "1. Fourth sibling numbered bullet",
      "  1. Nested numbered sub-item",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeNestedBulletReview("REQUEST CHANGES"),
          body,
          bodyDigest: "mixed-markers-nesting",
        },
      ],
    });

    expect(result.findings).toHaveLength(4);
    expect(result.findings.map((finding) => finding.title)).toEqual([
      "First sibling finding",
      "Second sibling with asterisk",
      "Third sibling with unicode bullet after blank line",
      "Fourth sibling numbered bullet",
    ]);
    expect(result.findings[0]?.description).toBe(
      [
        "First sibling finding",
        "  - Two-space evidence",
        "    - Four-space detail",
        "\t- Tab-indented detail",
      ].join("\n"),
    );
    expect(result.findings[2]?.description).toBe(
      [
        "Third sibling with unicode bullet after blank line",
        "  * Nested asterisk under third sibling",
      ].join("\n"),
    );
    expect(result.findings[3]?.description).toBe(
      ["Fourth sibling numbered bullet", "  1. Nested numbered sub-item"].join("\n"),
    );
  });

  it("splits uniformly indented top-level bullets and attaches indented continuation prose", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "  - Indented first finding",
      "    Continuation prose without a bullet",
      "",
      "    Continuation paragraph after blank line",
      "    - Nested evidence under indented first finding",
      "  - Indented second finding",
      "### 2. Numbered subsection after bullet findings",
      "Subsection body.",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeNestedBulletReview("REQUEST CHANGES"),
          body,
          bodyDigest: "uniform-indented-prose",
        },
      ],
    });

    expect(result.findings).toHaveLength(3);
    expect(result.findings.map((finding) => finding.title)).toEqual([
      "Indented first finding",
      "Indented second finding",
      "Numbered subsection after bullet findings",
    ]);
    expect(result.findings[0]?.description).toBe(
      [
        "Indented first finding",
        "    Continuation prose without a bullet",
        "    Continuation paragraph after blank line",
        "    - Nested evidence under indented first finding",
      ].join("\n"),
    );
    expect(result.findings[2]?.description).toBe(
      ["Numbered subsection after bullet findings", "Subsection body."].join("\n"),
    );
  });

  it("does not let dedented siblings or indented fences mask a genuine blocking finding", () => {
    const body = [
      "## Verdict: BLOCK",
      "",
      "## Material Findings",
      "",
      "  - Context bullet indented two spaces",
      "    - Nested context evidence",
      "- **HIGH**: Genuine blocking finding after dedent",
      "  - **Evidence:** Reproduce inside indented fences below.",
      "  ```ts",
      "  ## Fake Section",
      "  ### 2. Fake Heading",
      "  - Fake bullet inside two-space fence",
      "  ---",
      "  ```",
      "    ~~~~markdown",
      "    ## Another Fake Section",
      "    - Fake bullet inside four-space tilde fence",
      "    ~~~~",
      "- **BLOCKER**: Second genuine blocking finding after fenced evidence",
      "  - **Smallest robust fix:** Keep fence tracking intact.",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeNestedBulletReview("BLOCK"),
          body,
          bodyDigest: "masking-fences",
        },
      ],
    });

    expect(result.findings).toHaveLength(3);
    expect(result.findings.map((finding) => finding.title)).toEqual([
      "Context bullet indented two spaces",
      "**HIGH**: Genuine blocking finding after dedent",
      "**BLOCKER**: Second genuine blocking finding after fenced evidence",
    ]);
    expect(result.findings.map((finding) => [finding.severity, finding.isBlocking])).toEqual([
      ["BLOCKER", true],
      ["HIGH", true],
      ["BLOCKER", true],
    ]);
    expect(result.findings[1]?.description).toContain("  ## Fake Section");
    expect(result.findings[1]?.description).toContain("    ~~~~markdown");
    expect(result.findings[2]?.description).toBe(
      [
        "**BLOCKER**: Second genuine blocking finding after fenced evidence",
        "  - **Smallest robust fix:** Keep fence tracking intact.",
      ].join("\n"),
    );
  });

  it("keeps a deeply indented fence marker inside the parent and retains the next finding", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "- LOW: Parent",
      "  ```markdown",
      "      ```",
      "  ### 9. HIGH: Example only",
      "  ```",
      "- HIGH: Real finding",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [{ ...makeNestedBulletReview("REQUEST CHANGES"), body, bodyDigest: "deep-fence" }],
    });

    expect(result.findings.map((finding) => finding.title)).toEqual([
      "LOW: Parent",
      "HIGH: Real finding",
    ]);
    expect(result.findings.map((finding) => [finding.severity, finding.isBlocking])).toEqual([
      ["LOW", false],
      ["HIGH", true],
    ]);
    expect(result.findings[0]?.description).toContain("### 9. HIGH: Example only");
    expect(result.findings[0]?.description).toContain("      ```");
  });

  it("ends an unclosed bullet fence at the next sibling finding", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "- LOW: Context",
      "    ```text",
      "    Evidence without a closing marker.",
      "flush-left code stays inside the fence",
      "  ## Still inside the open fence",
      "- HIGH: Real finding",
      "",
      "## Unverified Assumptions",
      "",
      "- This assumption stays outside material findings.",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        { ...makeNestedBulletReview("REQUEST CHANGES"), body, bodyDigest: "unclosed-bullet-fence" },
      ],
    });

    expect(
      result.findings.map((finding) => [finding.title, finding.severity, finding.isBlocking]),
    ).toEqual([
      ["LOW: Context", "LOW", false],
      ["HIGH: Real finding", "HIGH", true],
    ]);
    expect(result.findings[0]?.description).toContain("Evidence without a closing marker.");
    expect(result.findings[0]?.description).toContain("flush-left code stays inside the fence");
    expect(result.findings[0]?.description).toContain("Still inside the open fence");
    expect(result.findings[0]?.description).not.toContain("Real finding");
    expect(result.findings[1]?.description).toBe("HIGH: Real finding");
    expect(result.findings.map((finding) => finding.description).join("\n")).not.toContain(
      "This assumption stays outside",
    );
  });

  it("keeps an indented heading attached to the owning bullet", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "- First finding",
      "  ## Looks like a subheading, actually continuation",
      "  More continuation prose",
      "- HIGH: Second finding",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        { ...makeNestedBulletReview("REQUEST CHANGES"), body, bodyDigest: "indented-heading" },
      ],
    });

    expect(result.findings.map((finding) => finding.title)).toEqual([
      "First finding",
      "HIGH: Second finding",
    ]);
    expect(result.findings[0]?.description).toContain(
      "## Looks like a subheading, actually continuation",
    );
    expect(result.findings[0]?.description).toContain("More continuation prose");
    expect(result.findings[1]?.isBlocking).toBe(true);
  });

  it("closes a numbered-item fence at the marker column and keeps the next finding", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "1. LOW: Numbered parent",
      "   ```ts",
      "   inside",
      "  ```",
      "- HIGH: Dash sibling",
      "  ### 2. HIGH: Sibling heading",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        { ...makeNestedBulletReview("REQUEST CHANGES"), body, bodyDigest: "numbered-fence" },
      ],
    });

    expect(result.findings.map((finding) => finding.title)).toEqual([
      "LOW: Numbered parent",
      "HIGH: Dash sibling",
      "HIGH: Sibling heading",
    ]);
    expect(result.findings[0]?.description).toContain("inside");
    expect(result.findings[0]?.description).not.toContain("Sibling heading");
    expect(result.findings[1]?.isBlocking).toBe(true);
    expect(result.findings[2]?.isBlocking).toBe(true);
  });

  it("ignores empty bullets, dividers, pre-bullet fences, and stops attaching after unindented prose", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "```text",
      "- Pre-bullet fenced note is ignored when no finding is active",
      "```",
      "-   ",
      "1.   ",
      "- First real bullet finding",
      "  - Nested detail on first finding",
      "Unindented prose clears list attachment.",
      "  Indented line after prose is not attached to previous bullet.",
      "---",
      "- Second real bullet finding after divider",
      "---",
      "  Indented line after divider is not attached to second bullet.",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeNestedBulletReview("REQUEST CHANGES"),
          body,
          bodyDigest: "edge-boundaries",
        },
      ],
    });

    expect(result.findings).toHaveLength(2);
    expect(result.findings.map((finding) => finding.title)).toEqual([
      "First real bullet finding",
      "Second real bullet finding after divider",
    ]);
    expect(result.findings[0]?.description).toBe(
      ["First real bullet finding", "  - Nested detail on first finding"].join("\n"),
    );
    expect(result.findings[1]?.description).toBe("Second real bullet finding after divider");
  });

  it("retains retracted findings as resolved and non-blocking while keeping unretracted siblings blocking", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "### 1. HIGH: Stale waiver path",
      "Re-reading the group check shows the gate behaves correctly. Not a defect here.",
      "### 2. MEDIUM: Regex construction style",
      "The helper has no behavioral issue; dropping this from findings.",
      "### 3. HIGH: Missing head-SHA check on rate-limit comment",
      "No test confirms non-head comments are rejected before populating rateLimitedAt.",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body,
          bodyDigest: "mixed-retracted",
        },
      ],
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.verdict).toBe("CHANGES_REQUESTED");
    expect(result.findings).toHaveLength(3);
    expect(
      result.findings.map((finding) => [
        finding.id,
        finding.severity,
        finding.isBlocking,
        finding.isResolved,
      ]),
    ).toEqual([
      ["deepseek_finding_1", "HIGH", false, true],
      ["deepseek_finding_2", "MEDIUM", false, true],
      ["deepseek_finding_3", "HIGH", true, false],
    ]);
    expect(result.findings.filter((finding) => finding.isBlocking && !finding.isResolved)).toEqual([
      expect.objectContaining({
        id: "deepseek_finding_3",
        title: "HIGH: Missing head-SHA check on rate-limit comment",
      }),
    ]);
    expect(ReviewerExecutionRecordSchema.safeParse(result).success).toBe(true);
  });

  it.each(["REQUEST CHANGES", "BLOCK"] as const)(
    "marks all retracted findings resolved under %s without failing optional policy",
    (rawVerdict) => {
      const body = [
        `## Verdict: ${rawVerdict}`,
        "",
        "## Material Findings",
        "",
        "### 1. HIGH: First withdrawn concern",
        "Verified against callers: **not a defect**.",
        "### 2. MEDIUM: Second withdrawn concern",
        "It matches prior behavior. No regression.",
      ].join("\n");

      const reviewer = normalizeDeepSeekReviewer({
        headSha,
        reviews: [
          {
            ...makeSubsectionReview(rawVerdict, "## Unverified Assumptions"),
            body,
            bodyDigest: `all-retracted-${rawVerdict}`,
          },
        ],
      });

      expect(reviewer.verdict).toBe("CHANGES_REQUESTED");
      expect(reviewer.findings).toHaveLength(2);
      expect(reviewer.findings.map((finding) => [finding.isBlocking, finding.isResolved])).toEqual([
        [false, true],
        [false, true],
      ]);
      expect(ReviewerExecutionRecordSchema.safeParse(reviewer).success).toBe(true);

      const snapshot = createReviewSnapshot({
        repository: "owner/repo",
        pullRequestNumber: 265,
        headSha,
        baseSha: "base",
        isDraft: false,
        capturedAt: "2026-12-07T04:00:00Z",
        unresolvedThreadCount: 0,
        blockingDecisionCount: 0,
        checkRuns: {},
        reviewers: { "deepseek-review": reviewer },
      });
      const config = { ...createDefaultConfig(), requiredChecks: [], requiredReviewers: [] };
      const evaluation = evaluatePolicy({
        snapshot,
        config,
        finalSnapshot: { headSha, stateFingerprint: snapshot.stateFingerprint },
        executionErrors: [],
        repositoryRules: [],
        codeEvidenceSatisfied: true,
      });

      expect(evaluation.verdict).toBe("PASS");
    },
  );

  it.each([
    ["bold not a defect", "Confirmed **not a defect** after tracing callers."],
    ["italic no confirmed defect", "Actually _no confirmed defect_ here."],
    ["bold no confirmed bug", "**No confirmed bug in classification.**"],
    ["no defect remains", "After re-checking bounds, no defect remains."],
    ["standalone no defect", "Everything checks out: no defect."],
    ["not defect-worthy", "Stylistic preference only. Not defect-worthy."],
    ["no regression", "Same semantics as before. No regression."],
    ["no regression introduced", "No regression was introduced by this change."],
    ["retract severity", "I retract the MEDIUM severity on closer reading."],
    ["retract my finding", "I retract my finding."],
    ["withdrawn finding", "Withdrawn this finding after tracing callers."],
    ["retract this", "I retract this."],
    ["downgrade to advisory", "Downgrading to advisory since behavior is intentional."],
    ["downgraded to advisory", "Downgraded to advisory."],
    ["advisory not medium", "This is **ADVISORY** not MEDIUM."],
    ["confirmed ok", "Path guard handles both cases. Confirmed OK."],
    ["standalone confirmed ok", "Confirmed OK."],
    ["no issue documenting", "No issue; documenting that the invariant holds."],
    ["standalone no issue found", "No issue found."],
    ["standalone no issue here", "No issue here."],
    ["no change required", "No change required."],
    ["dropping from findings", "Purely stylistic; dropping this from findings."],
    ["nested bullet retraction", "  - **Re-check:** __not a defect__; no change required."],
    ["indented paragraph continuation", "Initial observation on the first line\n    Confirmed OK."],
    [
      "negated then genuine regression retraction",
      "They said not no regression. Confirmed: no regression was introduced here.",
    ],
    ["negated then genuine retract this", "Do not retract this. On re-check, retract this."],
  ])("detects self-retraction phrasing (%s)", (_label, proseLine) => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      proseLine.startsWith("  -")
        ? `- **HIGH**: Nested retraction case\n${proseLine}`
        : `### 1. HIGH: Withdrawn item\n${proseLine}`,
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body,
          bodyDigest: `retraction-${_label}`,
        },
      ],
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.isBlocking).toBe(false);
    expect(result.findings[0]?.isResolved).toBe(true);
  });

  it.each([
    ["not a valid hex SHA", "The parser accepts input that is not a valid hex SHA."],
    ["no issue link", "Validation passes when the PR description has no issue link."],
    ["references no issue", "The commit message references no issue."],
    ["does not fix the defect", "The fallback path still does not fix the defect."],
    ["no regression test", "There is no regression test covering empty payloads."],
    ["not a regression test", "This assertion checks formatting, not a regression test."],
    ["not a bug fix", "This silently masks the error, not a bug fix."],
    ["downgrading TLS", "Downgrading TLS to 1.0 exposes the session to attack."],
    ["cannot confirm from diff", "Cannot confirm from the diff alone without checking callers."],
    [
      "inline code span",
      "The matcher rejects `not a defect`, `a `` b`, and ``no confirmed defect`` as well as \\`escaped\\` and `unclosed backticks.",
    ],
    ["snake_case identifier", "The flag is_not_a_defect_yet remains false on error paths."],
    [
      "qualified no change required with contrast",
      "The guard is missing; no change required in the caller but the callee still crashes",
    ],
    [
      "qualified confirmed ok with contrast",
      "Confirmed OK on the happy path, but the error path throws",
    ],
    [
      "qualified no issue found with contrast",
      "No issue found on the happy path, while the error path crashes",
    ],
    ["no issue here with contrast", "No issue here, however the null path still throws."],
    ["confirmed ok with semicolon contrast", "Confirmed OK; however, the error path throws."],
    ["multiline contrast after retraction", "Confirmed OK.\nHowever, the error path throws."],
    ["not a defect with contrast", "Not a defect in the caller, but the callee crashes."],
    [
      "not a regression contrasting new bug",
      "This is not a regression; the new endpoint has never checked authorization and exposes private records.",
    ],
    ["negated withdraw instruction", "Do not withdraw this finding until the race is covered."],
  ])("keeps genuine blocking findings open when prose contains %s", (_label, proseLine) => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      `### 1. HIGH: Genuine defect (${_label})`,
      proseLine,
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body,
          bodyDigest: `genuine-${_label}`,
        },
      ],
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.isBlocking).toBe(true);
    expect(result.findings[0]?.isResolved).toBe(false);
  });

  it.each([
    [
      "fenced code block in subsection",
      [
        "### 1. HIGH: Fenced retraction example",
        "```markdown",
        "not a defect",
        "```",
        "The actual bug remains unresolved.",
      ],
    ],
    [
      "indented fence inside bullet finding",
      [
        "- **HIGH**: Bullet with indented fence",
        "    ```text",
        "    no confirmed defect",
        "    ```",
        "  The null check is still missing.",
      ],
    ],
    [
      "nested bullet owning deeper fence",
      [
        "- **HIGH**: Nested bullet fence",
        "  - **Evidence:**",
        "    ```ts",
        "    not a defect",
        "    ```",
        "  - **Impact:** Fails on empty input.",
      ],
    ],
    [
      "blockquote and lazy continuation",
      [
        "### 1. HIGH: Quoted retraction text",
        "> Prior note claimed:",
        "not a defect",
        "",
        "#### Verification",
        "Still fails boundary check.",
      ],
    ],
    [
      "indented blockquote inside bullet",
      [
        "- **HIGH**: Bullet with quoted retraction",
        "  > Confirmed OK.",
        "  Real bug remains in caller.",
      ],
    ],
    [
      "indented code block in subsection",
      [
        "### 1. HIGH: Indented code block",
        "The snippet below must not retract:",
        "",
        "    not a defect",
        "---",
        "Boundary guard is missing.",
      ],
    ],
    [
      "indented list-like code block in subsection",
      [
        "### 1. HIGH: Indented list-like code block",
        "Example output:",
        "",
        "    - not a defect",
        "Authorization is still missing.",
      ],
    ],
    [
      "multiline inline code span",
      [
        "### 1. HIGH: Multiline inline code span",
        "The payload starts with `example",
        "not a defect",
        "` and triggers an unhandled exception.",
      ],
    ],
    [
      "nested bullet starting with fence",
      [
        "### 1. HIGH: Nested bullet fence",
        "- ```text",
        "  not a defect",
        "  ```",
        "Validation is still missing.",
      ],
    ],
    [
      "nested bullet starting with blockquote",
      [
        "### 1. HIGH: Nested bullet blockquote",
        "- > Confirmed OK.",
        "Authorization is still missing.",
      ],
    ],
  ])("ignores retraction phrases inside %s", (_label, findingLines) => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      ...findingLines,
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body,
          bodyDigest: `spoof-${_label}`,
        },
      ],
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.isBlocking).toBe(true);
    expect(result.findings[0]?.isResolved).toBe(false);
  });

  it("detects prose retraction after a blank line ends a blockquote and handles unclosed bullet fences", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "### 1. HIGH: Retracted after blank-line blockquote break",
      "> Prior quote about an edge case.",
      "",
      "Actually re-reading: not a defect.",
      "### 2. HIGH: Unclosed nested bullet fence does not leak",
      "- **HIGH**: Parent bullet with unclosed fence",
      "    ```ts",
      "    not a defect",
      "- **HIGH**: Sibling after unclosed fence",
      "  Missing validation on boundary.",
      "### 3. HIGH: Unclosed nested bullet fence stops before retracted sibling",
      "- **HIGH**: Parent bullet with unclosed fence",
      "    ```ts",
      "    still broken",
      "- **HIGH**: Sibling retracted in prose",
      "  Confirmed OK.",
      "### 4. HIGH: Heading breaks blockquote without blank line before retraction",
      "> Quoted text",
      "#### Note",
      "No change required.",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body,
          bodyDigest: "blockquote-break-and-unclosed-fence",
        },
      ],
    });

    expect(
      result.findings.map((finding) => [finding.severity, finding.isBlocking, finding.isResolved]),
    ).toEqual([
      ["HIGH", false, true],
      ["HIGH", true, false],
      ["HIGH", false, true],
      ["HIGH", false, true],
    ]);
  });

  it("ignores retraction phrases in finding titles while keeping those findings blocking", () => {
    const subsectionBody = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "### 1. HIGH: No issue here means the rate-limit guard is skipped",
      "On the non-head path the code returns early.",
      "### 2. HIGH: Not defect-worthy? It is.",
      "The empty-input path crashes.",
      "### 3. HIGH: No change required",
    ].join("\n");
    const bulletBody = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "- **HIGH**: Not a defect-worthy concern about bounds check",
      "  Missing null check.",
      "- **HIGH**: Confirmed OK in title only",
    ].join("\n");

    const subsectionResult = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body: subsectionBody,
          bodyDigest: "title-retraction-subsection",
        },
      ],
    });
    const bulletResult = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body: bulletBody,
          bodyDigest: "title-retraction-bullet",
        },
      ],
    });

    expect(
      subsectionResult.findings.map((finding) => [
        finding.severity,
        finding.isBlocking,
        finding.isResolved,
      ]),
    ).toEqual([
      ["HIGH", true, false],
      ["HIGH", true, false],
      ["HIGH", true, false],
    ]);
    expect(
      bulletResult.findings.map((finding) => [
        finding.severity,
        finding.isBlocking,
        finding.isResolved,
      ]),
    ).toEqual([
      ["HIGH", true, false],
      ["HIGH", true, false],
    ]);
  });

  it.each([
    ["affirmative withdraw finding", "I withdraw this finding."],
    ["wrapped affirmative withdrawal", "I withdraw\nthis finding."],
    ["unqualified no confirmed defect", "No confirmed defect."],
    [
      "removed after tracing trailing note",
      "No defect; retracted.\n*(Removed after tracing: equivalent semantics.)*",
    ],
  ])("resolves affirmative retractions under tightened rules (%s)", (_label, proseLine) => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      `### 1. HIGH: Withdrawn item (${_label})`,
      proseLine,
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body,
          bodyDigest: `tightened-positive-${_label}`,
        },
      ],
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.isBlocking).toBe(false);
    expect(result.findings[0]?.isResolved).toBe(true);
  });

  it("handles bullet titles with inline code spans closing before a genuine retraction", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "- **HIGH**: Check `foo",
      "  bar` - actually no defect here.",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body,
          bodyDigest: "bullet-title-code-span-before-retraction",
        },
      ],
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.isBlocking).toBe(false);
    expect(result.findings[0]?.isResolved).toBe(true);
  });

  it.each([
    [
      "conditional would withdraw if",
      "I would withdraw this finding if the null check were added.",
    ],
    ["future will withdraw once", "I will withdraw this finding once tests pass."],
    ["leading if conditional withdraw", "If the null check is added, I withdraw this finding."],
    ["contraction would withdraw", "I'd withdraw this finding."],
    ["wrapped negation across soft line break", "Do not\nwithdraw this finding."],
    [
      "component reassurance followed by open defect",
      "No confirmed defect in the parser. The writer still drops the null check.",
    ],
    [
      "open defect followed by component reassurance",
      "The writer still drops the null check. No confirmed defect in the parser.",
    ],
    [
      "that said rebuttal after confirmed ok",
      "Confirmed OK on re-read. That said, the null check is definitely still missing.",
    ],
    ["even so rebuttal after confirmed ok", "Confirmed OK. Even so, the error path throws."],
    [
      "nevertheless rebuttal after confirmed ok",
      "Confirmed OK. Nevertheless the null path throws.",
    ],
    ["question form", "No confirmed defect?"],
  ])(
    "keeps conditional, wrapped-negated, and open-defect findings blocking (%s)",
    (_label, prose) => {
      const body = [
        "## Verdict: REQUEST CHANGES",
        "",
        "## Material Findings",
        "",
        `### 1. HIGH: Still blocking (${_label})`,
        prose,
      ].join("\n");

      const result = normalizeDeepSeekReviewer({
        headSha,
        reviews: [
          {
            ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
            body,
            bodyDigest: `tightened-negative-${_label}`,
          },
        ],
      });

      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.isBlocking).toBe(true);
      expect(result.findings[0]?.isResolved).toBe(false);
    },
  );

  it("retains multiline inline code-span context opened on a bullet title", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "- **HIGH**: Crashes for `payload",
      "  not a defect",
      "  ` input still crashes.",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body,
          bodyDigest: "bullet-title-multiline-code-span",
        },
      ],
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.isBlocking).toBe(true);
    expect(result.findings[0]?.isResolved).toBe(false);
  });

  it("keeps top-level bullet sibling findings isolated after an unclosed fenced code block", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "- **HIGH**: Parent bullet with unclosed fence",
      "    ```ts",
      "    not a defect",
      "- **HIGH**: Sibling genuinely blocking",
      "  Missing validation on boundary.",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeNestedBulletReview("REQUEST CHANGES"),
          body,
          bodyDigest: "top-level-bullet-unclosed-fence",
        },
      ],
    });

    expect(result.findings).toHaveLength(2);
    expect(
      result.findings.map((finding) => [finding.severity, finding.isBlocking, finding.isResolved]),
    ).toEqual([
      ["HIGH", true, false],
      ["HIGH", true, false],
    ]);
  });

  it.each([
    [
      "withdrawal followed by neutral same-paragraph sentence",
      "I withdraw this finding. Both paths enforce the same bounds.",
    ],
    [
      "withdrawal followed by neutral paragraph",
      "I withdraw this finding.\n\nBoth paths enforce the same bounds.",
    ],
    [
      "withdrawal followed by negated defect explanation",
      "I withdraw this finding. Empty input does not crash because the guard returns early.",
    ],
  ])("preserves retraction across neutral follow-ups (%s)", (_label, prose) => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      `### 1. HIGH: Withdrawn with neutral explanation (${_label})`,
      prose,
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body,
          bodyDigest: `neutral-followup-${_label}`,
        },
      ],
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.isBlocking).toBe(false);
    expect(result.findings[0]?.isResolved).toBe(true);
  });

  it.each([
    [
      "code removal defect report after tracing",
      "The null check was removed after tracing the call path, so empty input crashes.",
    ],
    [
      "withdrawal followed by ongoing defect assertion",
      "I withdraw this finding. The writer still drops the null check.",
    ],
    [
      "withdrawal followed by defect paragraph without still",
      "I withdraw this finding.\n\nThe writer drops the null check.",
    ],
    [
      "confirmed ok followed by caller failure without contrastive word",
      "Confirmed OK. The caller fails on empty input.",
    ],
  ])("re-opens findings when code removal or ongoing defect follows (%s)", (_label, prose) => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      `### 1. HIGH: Open defect (${_label})`,
      prose,
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body,
          bodyDigest: `ongoing-defect-${_label}`,
        },
      ],
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.isBlocking).toBe(true);
    expect(result.findings[0]?.isResolved).toBe(false);
  });

  it("ignores findings from DeepSeek review 6253561731 retracted with bare bold Retracted and Retract this too", () => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      "### 1. HIGH: `if:` on `existing-tag` capture is checked via `$?` after `if`, which is always 0",
      "",
      "**Retracted** \u2014 `$?` is correctly captured in both `existing-tag` and the publish script because the assignment is the first command in the `else` body. Not a defect.",
      "",
      `### 2. HIGH: \`git show "\${["$", "{RELEASE_VERSION}"].join("")}:SHA256SUMS.txt"\` trusts the remote tag, but the \`descendant_count\` / embedding checks permit the tag commit to redecorate files independently`,
      "",
      "**Retracted** \u2014 the whitelist plus `sha256sum -c` plus `cmp -s` against the embedded source's `action.yml` closes the obvious path. The remaining trust is: `dist/action.js` is verified by the rebuild of `embedded_sha`; `action.yml` is verified by `cmp`; `dist/action.js.map` is not independently rebuilt/compared to `embedded_sha`'s output, only covered by the tag-internal `SHA256SUMS.txt` (attacker-controllable tamper requires the tag itself to be forged, which is the same trust level as the release assets).",
      "",
      "**Retract this too** \u2014 the tag is the trust boundary; if an attacker can push a tag, they own the release regardless.",
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body,
          bodyDigest: "retracted-6253561731",
        },
      ],
    });

    expect(result.findings).toHaveLength(2);
    expect(
      result.findings.map((finding) => [finding.severity, finding.isBlocking, finding.isResolved]),
    ).toEqual([
      ["HIGH", false, true],
      ["HIGH", false, true],
    ]);
  });

  it.each([
    ["bare bold Retracted with em dash", "**Retracted** \u2014 not an issue."],
    ["bare bold Retracted with colon", "**Retracted:** duplicate of the guard above."],
    ["bare bold Retracted with period", "**Retracted**."],
    ["bare Withdrawn with em dash", "Withdrawn \u2014 covered by the allowlist."],
    [
      "bold Retract this too with em dash",
      "**Retract this too** \u2014 the tag is the trust boundary.",
    ],
    ["bold Retract this too with period", "**Retract this too**."],
    ["bold Withdraw this as well with period", "**Withdraw this as well**."],
    [
      "bare Retracted after en dash lead-in",
      "The check passed \u2013 Retracted \u2013 this was expected.",
    ],
    ["bare bold Retracted followed by newline", "**Retracted**\n\nNot an issue."],
    [
      "withdrawal followed by post-verb breaks nothing",
      "I retract this finding: the change breaks nothing.",
    ],
    [
      "withdrawal followed by post-verb drops no fields",
      "I retract this finding: the writer drops no fields.",
    ],
    ["explicit first-person I retract this too", "I retract this too."],
  ])("marks bare retraction and this-too forms resolved (%s)", (_label, prose) => {
    const body = [
      "## Verdict: REQUEST CHANGES",
      "",
      "## Material Findings",
      "",
      `### 1. HIGH: Withdrawn item (${_label})`,
      prose,
    ].join("\n");

    const result = normalizeDeepSeekReviewer({
      headSha,
      reviews: [
        {
          ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
          body,
          bodyDigest: `bare-retracted-${_label}`,
        },
      ],
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.isBlocking).toBe(false);
    expect(result.findings[0]?.isResolved).toBe(true);
  });

  it.each([
    ["negated Not retracted", "Not retracted \u2014 the guard is missing."],
    ["attributive retracted commit", "The retracted commit still breaks auth."],
    [
      "conditional Retracted only if",
      "**Retracted** \u2014 only if the caller checks permissions.",
    ],
    ["trailing contrast Retracted but", "**Retracted** \u2014 but the race condition remains."],
    [
      "Retracted followed by ongoing defect sentence",
      "**Retracted** \u2014 the obvious path is closed. The writer still drops the null check.",
    ],
    ["conditional Retract this too if", "**Retract this too** if tests pass."],
    ["imperative negation Do not retract this too", "Do not **retract this too**."],
    [
      "Retract this too followed by missing guard sentence",
      "**Retract this too** \u2014 the tag is the trust boundary. The null check is still missing.",
    ],
    ["question Retracted", "**Retracted?**"],
    ["question Retract this too", "**Retract this too?**"],
    [
      "same-sentence Retracted with ongoing defect",
      "Retracted: the earlier fix was reverted, so the null check is missing.",
    ],
    [
      "same-sentence Retracted em dash with defect verb",
      "**Retracted** \u2014 the writer drops the null check.",
    ],
    [
      "same-sentence Retract this too with ongoing defect",
      "**Retract this too** \u2014 empty input crashes.",
    ],
    [
      "trailing contrast Retract this too but",
      "**Retract this too** \u2014 but the null check is still missing.",
    ],
    [
      "bullet list starting with attributive Retracted findings",
      "- Retracted findings remain open in the fallback path.",
    ],
    ["advisory Consider retracting this too", "Consider retracting this too."],
    ["advisory Suggest withdrawing this", "I suggest withdrawing this."],
    [
      "still has no null check is not negated by post-verb rule",
      "I retract this finding: the handler still has no null check.",
    ],
    [
      "post-verb breaks nothing followed by real crash assertion",
      "I retract this finding: the change breaks nothing; empty input crashes.",
    ],
  ])(
    "keeps negated, attributive, conditional, and re-opened defects blocking (%s)",
    (_label, prose) => {
      const body = [
        "## Verdict: REQUEST CHANGES",
        "",
        "## Material Findings",
        "",
        `### 1. HIGH: Open defect (${_label})`,
        prose,
      ].join("\n");

      const result = normalizeDeepSeekReviewer({
        headSha,
        reviews: [
          {
            ...makeSubsectionReview("REQUEST CHANGES", "## Unverified Assumptions"),
            body,
            bodyDigest: `bare-retracted-negative-${_label}`,
          },
        ],
      });

      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.isBlocking).toBe(true);
      expect(result.findings[0]?.isResolved).toBe(false);
    },
  );
});
