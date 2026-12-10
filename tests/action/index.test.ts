import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Octokit } from "@octokit/rest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ActionRuntimeOptions,
  ALLOWED_WORKFLOW_RUN_NAMES,
  appendStepSummary,
  createDefaultOctokitApprovalClient,
  runAction as executeAction,
  executeIfAutoRun,
  extractPullRequestNumber,
  getActionInput,
  isSelfTriggeredEvent,
  loadEventPayload,
  MERGE_VERDICT_APPROVAL_BODY_PREFIX,
  type PullRequestCollector,
  parseAllowedWorkflowNames,
  parseBooleanInput,
  parseRepository,
  shouldAutoRun,
  writeActionOutput,
} from "../../src/action/index.js";
import type { GitHubPullRequestData } from "../../src/collector/github-collector.js";
import { VERSION } from "../../src/index.js";
import type { ApprovalClient, ApprovalReview } from "../../src/publisher/approval-provider.js";
import type {
  ChecksClient,
  CreateCheckRunParams,
  UpdateCheckRunParams,
} from "../../src/publisher/checks-api.js";

function createPullRequestFixture(
  overrides: Partial<GitHubPullRequestData> = {},
): GitHubPullRequestData {
  const headSha = overrides.headSha ?? "fae800c4bf2c14072460e4b2a1790f29c96385a9";
  const baseSha = overrides.baseSha ?? "abce24b54d40470d402f8052c31c5a2f0e0dc0a8";
  return {
    repository: "gordonpn/merge-verdict",
    pullRequestNumber: 42,
    headSha,
    baseSha,
    headRef: "feat/action",
    baseRef: "main",
    isFork: false,
    isDraft: false,
    mergeable: true,
    authorLogin: "octocat",
    evaluationSha: headSha,
    policyVersion: baseSha,
    changedFilePaths: ["docs/guide.md"],
    reviewThreads: [],
    conversationComments: [],
    reviews: [],
    checkRuns: [
      {
        id: 101,
        name: "ci / test",
        status: "completed",
        conclusion: "success",
        commitSha: headSha,
        detailsUrl: "https://github.com/gordonpn/merge-verdict/runs/101",
        output: {
          title: "Passed",
          summary: "All tests passed",
          text: null,
        },
        startedAt: "2026-11-14T12:00:00Z",
        completedAt: "2026-11-14T12:01:00Z",
      },
    ],
    commitStatuses: [],
    policyContent: [
      "required_checks:",
      "  - ci / test",
      "approval:",
      "  required_check: merge-verdict",
      "  risk:",
      "    low:",
      "      paths:",
      '        - "docs/**"',
      "      automated_approval: allowed",
      "      require_human_review: false",
      "      effort: lite",
    ].join("\n"),
    ...overrides,
  };
}

function createChecksFixture() {
  const createCheckRun = vi.fn(async (params: CreateCheckRunParams) => ({
    id: 1,
    htmlUrl: "https://example.test/check",
    status: params.status,
    conclusion: params.conclusion,
  }));
  const updateCheckRun = vi.fn(async (params: UpdateCheckRunParams) => ({
    id: params.checkRunId,
    htmlUrl: "https://example.test/check",
    status: params.status ?? ("completed" as const),
    conclusion: params.conclusion ?? null,
  }));
  const client: ChecksClient = {
    getHeadSha: vi.fn(async () => createPullRequestFixture().headSha),
    listCheckRunsForRef: vi.fn(async () => []),
    createCheckRun,
    updateCheckRun,
    isOwnedCheckRun: (run) => run.externalId?.startsWith("merge-verdict:") ?? false,
  };
  return { client, createCheckRun, updateCheckRun };
}

function runAction(options: ActionRuntimeOptions) {
  return executeAction({ checksClient: createChecksFixture().client, ...options });
}

function parseGitHubOutputFile(content: string): Record<string, string> {
  const outputs: Record<string, string> = {};
  const lines = content.split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim()) {
      index += 1;
      continue;
    }
    const markerIndex = line.indexOf("<<");
    if (markerIndex === -1) {
      index += 1;
      continue;
    }
    const name = line.slice(0, markerIndex);
    const delimiter = line.slice(markerIndex + 2);
    const collected: string[] = [];
    index += 1;
    while (index < lines.length && lines[index] !== delimiter) {
      collected.push(lines[index] ?? "");
      index += 1;
    }
    outputs[name] = collected.join("\n");
    index += 1;
  }
  return outputs;
}

describe("GitHub Action environment and input helpers", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "merge-verdict-action-test-"));
  });

  afterEach(() => {
    process.exitCode = 0;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("reads hyphenated and underscored action inputs", () => {
    expect(
      getActionInput("github-token", {
        "INPUT_GITHUB-TOKEN": "  tok_hyphen  ",
      }),
    ).toBe("tok_hyphen");

    expect(
      getActionInput("github-token", {
        INPUT_GITHUB_TOKEN: "  tok_underscore  ",
      }),
    ).toBe("tok_underscore");

    expect(getActionInput("missing-input", {})).toBe("");
  });

  it("parses boolean inputs and rejects invalid strings", () => {
    expect(parseBooleanInput(undefined, false)).toBe(false);
    expect(parseBooleanInput("", true)).toBe(true);
    expect(parseBooleanInput("true")).toBe(true);
    expect(parseBooleanInput("TRUE")).toBe(true);
    expect(parseBooleanInput("1")).toBe(true);
    expect(parseBooleanInput("yes")).toBe(true);
    expect(parseBooleanInput("false")).toBe(false);
    expect(parseBooleanInput("0")).toBe(false);
    expect(parseBooleanInput("no")).toBe(false);
    expect(() => parseBooleanInput("maybe")).toThrow(TypeError);
  });

  it("parses comma- and newline-separated workflow allowlists with built-in fallback", () => {
    expect(parseAllowedWorkflowNames(undefined)).toBe(ALLOWED_WORKFLOW_RUN_NAMES);
    expect(parseAllowedWorkflowNames("")).toBe(ALLOWED_WORKFLOW_RUN_NAMES);
    expect(parseAllowedWorkflowNames("   ")).toBe(ALLOWED_WORKFLOW_RUN_NAMES);
    expect([...parseAllowedWorkflowNames(", , \n ")]).toEqual([]);

    expect([...parseAllowedWorkflowNames("CI, CI, Lint, CodeQL")]).toEqual([
      "CI",
      "Lint",
      "CodeQL",
    ]);
    expect([...parseAllowedWorkflowNames("CI\nBuild & Test\r\nCodeQL\n")]).toEqual([
      "CI",
      "Build & Test",
      "CodeQL",
    ]);
  });

  it("writes multiline outputs to GITHUB_OUTPUT and summaries to GITHUB_STEP_SUMMARY", () => {
    writeActionOutput("verdict", "PASS", {});
    appendStepSummary("Ignored when unset", {});

    const outputFile = join(tempDir, "github_output.txt");
    const summaryFile = join(tempDir, "step_summary.md");
    const env: NodeJS.ProcessEnv = {
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    };

    writeActionOutput("verdict", "PASS", env);
    writeActionOutput("summary", "Line 1\nLine 2", env);
    appendStepSummary("# Heading\n\nBody text", env);
    appendStepSummary("Already newline\n", env);

    const parsedOutputs = parseGitHubOutputFile(readFileSync(outputFile, "utf8"));
    expect(parsedOutputs).toEqual({
      verdict: "PASS",
      summary: "Line 1\nLine 2",
    });

    const summaryContent = readFileSync(summaryFile, "utf8");
    expect(summaryContent).toBe("# Heading\n\nBody text\nAlready newline\n");
  });

  it("loads valid JSON event payloads and throws on invalid JSON roots", () => {
    expect(loadEventPayload(undefined)).toBeNull();

    const validPath = join(tempDir, "event.json");
    writeFileSync(validPath, JSON.stringify({ pull_request: { number: 15 } }), "utf8");
    expect(loadEventPayload(validPath)).toEqual({ pull_request: { number: 15 } });

    const arrayPath = join(tempDir, "array.json");
    writeFileSync(arrayPath, JSON.stringify([1, 2, 3]), "utf8");
    expect(() => loadEventPayload(arrayPath)).toThrow(TypeError);
  });

  it("guards automatic module execution in tests and non-Actions environments", async () => {
    expect(shouldAutoRun({ GITHUB_ACTIONS: "true", VITEST: "true" })).toBe(false);
    expect(shouldAutoRun({ GITHUB_ACTIONS: "true", NODE_ENV: "test" })).toBe(false);
    expect(
      shouldAutoRun({
        GITHUB_ACTIONS: "true",
        MERGE_VERDICT_DISABLE_AUTORUN: "true",
      }),
    ).toBe(false);
    expect(shouldAutoRun({ GITHUB_ACTIONS: "false" })).toBe(false);
    expect(shouldAutoRun({ GITHUB_ACTIONS: "true", NODE_ENV: "production" })).toBe(true);
    expect(shouldAutoRun({ MERGE_VERDICT_FORCE_AUTORUN: "true" })).toBe(true);

    const summaryFile = join(tempDir, "autorun_summary.md");
    const skippedRunner = vi.fn().mockResolvedValue(undefined);
    executeIfAutoRun({ GITHUB_ACTIONS: "false" }, skippedRunner);
    expect(skippedRunner).not.toHaveBeenCalled();

    const failingRunner = vi.fn().mockRejectedValue("unhandled rejection");
    executeIfAutoRun(
      {
        MERGE_VERDICT_FORCE_AUTORUN: "true",
        GITHUB_STEP_SUMMARY: summaryFile,
      },
      failingRunner,
    );
    await Promise.resolve();
    expect(failingRunner).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
    expect(readFileSync(summaryFile, "utf8")).toContain("unhandled rejection");

    executeIfAutoRun({
      MERGE_VERDICT_FORCE_AUTORUN: "true",
      GITHUB_REPOSITORY: "",
      GITHUB_STEP_SUMMARY: summaryFile,
    });
    await Promise.resolve();
  });
});

describe("repository and pull request number extraction", () => {
  it("parses valid owner/repo coordinates and rejects invalid values", () => {
    expect(parseRepository("gordonpn/merge-verdict")).toEqual({
      owner: "gordonpn",
      repo: "merge-verdict",
      fullName: "gordonpn/merge-verdict",
    });
    expect(
      parseRepository(undefined, {
        repository: { full_name: "octo-org/octo.repo_1" },
      }),
    ).toEqual({
      owner: "octo-org",
      repo: "octo.repo_1",
      fullName: "octo-org/octo.repo_1",
    });
    expect(parseRepository("")).toBeNull();
    expect(parseRepository("only-owner")).toBeNull();
    expect(parseRepository("a/b/c")).toBeNull();
    expect(parseRepository("../repo")).toBeNull();
    expect(parseRepository("owner/..")).toBeNull();
  });

  it("extracts pull request numbers across workflow_dispatch, pull_request, issue_comment, and repository_dispatch", () => {
    expect(extractPullRequestNumber(undefined, null)).toBeNull();
    expect(extractPullRequestNumber(undefined, {})).toBeNull();
    expect(extractPullRequestNumber("42", { pull_request: { number: 99 } })).toBe(42);
    expect(extractPullRequestNumber("invalid", { pull_request: { number: 99 } })).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        inputs: { pull_request_number: "17" },
      }),
    ).toBe(17);

    expect(
      extractPullRequestNumber(undefined, {
        inputs: { pr_number: 23 },
      }),
    ).toBe(23);

    expect(
      extractPullRequestNumber(undefined, {
        client_payload: { pr_number: "31" },
      }),
    ).toBe(31);

    expect(
      extractPullRequestNumber(undefined, {
        pull_request: { number: 58 },
      }),
    ).toBe(58);

    expect(
      extractPullRequestNumber(undefined, {
        issue: { number: 64, pull_request: { url: "https://api.github.com/pulls/64" } },
      }),
    ).toBe(64);

    expect(
      extractPullRequestNumber(undefined, {
        issue: { number: 64 },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        check_run: { pull_requests: [{ number: 77 }] },
      }),
    ).toBe(77);

    expect(
      extractPullRequestNumber(undefined, {
        check_run: { name: "merge-verdict", pull_requests: [{ number: 77 }] },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        check_run: { name: "runner / merge-verdict", pull_requests: [{ number: 77 }] },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        check_run: {
          name: "ci / test",
          app: { slug: "github-actions" },
          pull_requests: [{ number: 77 }],
        },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        check_run: {
          name: "Custom Policy Check",
          app: { slug: "merge-verdict" },
          pull_requests: [{ number: 77 }],
        },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        sender: { login: "unrelated[bot]", type: "Bot" },
        check_run: {
          name: "custom-ci / test",
          pull_requests: [{ number: 77 }],
        },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        repository: { full_name: "gordonpn/merge-verdict" },
        workflow_run: {
          name: "ci",
          head_repository: { full_name: "gordonpn/merge-verdict" },
          pull_requests: [{ number: 88 }],
        },
      }),
    ).toBe(88);

    expect(
      extractPullRequestNumber(undefined, {
        repository: { full_name: "gordonpn/merge-verdict" },
        workflow_run: {
          name: "CI",
          head_repository: { full_name: "gordonpn/merge-verdict" },
          pull_requests: [{ number: 88 }],
        },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        repository: { full_name: "gordonpn/merge-verdict" },
        workflow_run: { name: "ci", pull_requests: [{ number: 88 }] },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        workflow_run: {
          name: "ci",
          head_repository: { full_name: "gordonpn/merge-verdict" },
          pull_requests: [{ number: 88 }],
        },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        workflow_run: { name: "unlisted-workflow", pull_requests: [{ number: 88 }] },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        workflow_run: { name: "ci", pull_requests: [{ number: 88 }, { number: 89 }] },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        check_run: { pull_requests: [{ number: 88 }, { number: 89 }] },
        workflow_run: { name: "ci", pull_requests: [{ number: 88 }] },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        check_run: { pull_requests: [{ number: 88 }] },
        workflow_run: { name: "ci", pull_requests: [{ number: 88 }, { number: 89 }] },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        check_run: { pull_requests: [{ number: 88 }] },
        workflow_run: { name: "ci", pull_requests: [{ number: 89 }] },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        check_run: { name: "custom-ci / test", pull_requests: [{ number: "88" }] },
        workflow_run: {
          name: "ci",
          head_repository: { full_name: "gordonpn/merge-verdict" },
          pull_requests: [{ number: 88 }],
        },
      }),
    ).toBe(88);

    expect(
      extractPullRequestNumber(undefined, {
        check_run: { name: "custom-ci / test", pull_requests: [{ number: "abc" }] },
        workflow_run: {
          name: "ci",
          head_repository: { full_name: "gordonpn/merge-verdict" },
          pull_requests: [{ number: 88 }],
        },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        check_run: { pull_requests: [{ number: 88 }] },
        workflow_run: {
          name: "ci",
          head_repository: { full_name: "gordonpn/merge-verdict" },
          pull_requests: [{ number: 88 }],
        },
      }),
    ).toBe(88);

    expect(
      extractPullRequestNumber(undefined, {
        workflow_run: { name: "ci", pull_requests: [] },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        repository: { full_name: "gordonpn/merge-verdict" },
        workflow_run: {
          name: "ci",
          head_repository: { full_name: "attacker/merge-verdict" },
          pull_requests: [{ number: 88 }],
        },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        repository: { full_name: "gordonpn/merge-verdict" },
        workflow_run: {
          name: "ci",
          head_repository: { full_name: "gordonpn/merge-verdict" },
          pull_requests: [{ number: 88 }],
        },
      }),
    ).toBe(88);

    expect(
      extractPullRequestNumber(
        undefined,
        {
          repository: { full_name: "acme/service" },
          workflow_run: {
            name: "CI",
            head_repository: { full_name: "acme/service" },
            pull_requests: [{ number: 88 }],
          },
        },
        new Set(["CI", "merge-verdict"]),
      ),
    ).toBe(88);

    expect(
      extractPullRequestNumber(
        undefined,
        {
          repository: { full_name: "acme/service" },
          workflow_run: {
            name: "merge-verdict",
            head_repository: { full_name: "acme/service" },
            pull_requests: [{ number: 88 }],
          },
        },
        new Set(["CI", "merge-verdict"]),
      ),
    ).toBeNull();

    expect(
      extractPullRequestNumber(
        undefined,
        {
          repository: { full_name: "acme/service" },
          workflow_run: {
            name: "PR Gate",
            head_repository: { full_name: "acme/service" },
            pull_requests: [{ number: 88 }],
          },
        },
        new Set(["CI", "PR Gate"]),
        "PR Gate",
      ),
    ).toBeNull();

    expect(extractPullRequestNumber("0", { pull_request: { number: 99 } })).toBeNull();
    expect(extractPullRequestNumber("-1", { pull_request: { number: 99 } })).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        check_run: { pull_requests: [{}] },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        pull_request: { number: true },
      }),
    ).toBeNull();

    expect(extractPullRequestNumber("0", {})).toBeNull();
    expect(extractPullRequestNumber("-5", {})).toBeNull();
  });

  it("accepts only the canonical decimal spelling for workflow dispatch pull request numbers", () => {
    expect(extractPullRequestNumber("42", { pull_request: { number: 99 } })).toBe(42);
    expect(extractPullRequestNumber(" 42", { pull_request: { number: 42 } })).toBeNull();
    expect(extractPullRequestNumber("42 ", { pull_request: { number: 42 } })).toBeNull();
    expect(extractPullRequestNumber("042", { pull_request: { number: 42 } })).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        inputs: { pull_request_number: "42" },
        pull_request: { number: 99 },
      }),
    ).toBe(42);
    expect(
      extractPullRequestNumber(undefined, {
        inputs: { pull_request_number: " 42" },
        pull_request: { number: 42 },
      }),
    ).toBeNull();
    expect(
      extractPullRequestNumber(undefined, {
        inputs: { pull_request_number: "42 " },
        pull_request: { number: 42 },
      }),
    ).toBeNull();
    expect(
      extractPullRequestNumber(undefined, {
        inputs: { pull_request_number: "042" },
        pull_request: { number: 42 },
      }),
    ).toBeNull();

    expect(
      extractPullRequestNumber(undefined, {
        client_payload: { pull_request_number: "42" },
      }),
    ).toBe(42);
    expect(
      extractPullRequestNumber(undefined, {
        client_payload: { pr_number: " 42" },
      }),
    ).toBeNull();
    expect(
      extractPullRequestNumber(undefined, {
        client_payload: { pull_request_number: "42 " },
      }),
    ).toBeNull();
    expect(
      extractPullRequestNumber(undefined, {
        client_payload: { pr_number: "042" },
      }),
    ).toBeNull();

    expect(extractPullRequestNumber(undefined, { pull_request: { number: 42 } })).toBe(42);
    expect(extractPullRequestNumber(undefined, { inputs: { pr_number: 42 } })).toBe(42);
    expect(
      extractPullRequestNumber(undefined, { client_payload: { pull_request_number: 42 } }),
    ).toBe(42);
  });
});

describe("isSelfTriggeredEvent loop prevention", () => {
  it.each([
    ["github-actions[bot]", "maintainer"],
    ["maintainer", "other-app[bot]"],
    ["", "maintainer"],
    ["maintainer", undefined],
  ] as const)(
    "skips bot-authored comment actions across actor %s and sender %s",
    (actor, sender) => {
      expect(
        isSelfTriggeredEvent({
          eventName: "issue_comment",
          actor,
          payload: {
            action: "deleted",
            ...(sender ? { sender: { login: sender, type: "User" } } : {}),
            comment: {
              user: { login: "github-actions[bot]" },
              author_association: "COLLABORATOR",
            },
          },
        }).skipped,
      ).toBe(true);
    },
  );

  it("requires same-author collaborator association on comment.author_association", () => {
    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "renovate",
        payload: {
          action: "edited",
          sender: { login: "renovate", type: "Bot" },
          comment: {
            user: { login: "github-actions[bot]" },
            author_association: "COLLABORATOR",
          },
        },
      }).skipped,
    ).toBe(true);

    // Human deletions of bot comments fail closed; maintainers refresh via workflow_dispatch.
    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "gordonpn",
        payload: {
          action: "deleted",
          sender: { login: "gordonpn", type: "User" },
          comment: {
            user: { login: "github-actions[bot]" },
            author_association: "COLLABORATOR",
          },
        },
      }).skipped,
    ).toBe(true);

    // Cross-author deletions of another human comment fail closed because comment.author_association belongs to the author.
    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "gordonpn",
        payload: {
          action: "deleted",
          sender: { login: "gordonpn", type: "User" },
          comment: {
            user: { login: "other-collaborator" },
            author_association: "COLLABORATOR",
          },
        },
      }).skipped,
    ).toBe(true);

    // Realistic GitHub webhook shape (no sender.author_association): same-author collaborator passes.
    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "gordonpn",
        payload: {
          action: "created",
          sender: { login: "gordonpn", type: "User" },
          comment: {
            user: { login: "gordonpn", type: "User" },
            author_association: "OWNER",
          },
        },
      }).skipped,
    ).toBe(false);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review_comment",
        actor: "gordonpn",
        payload: {
          action: "created",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          sender: { login: "gordonpn", type: "User" },
          comment: {
            user: { login: "gordonpn", type: "User" },
            author_association: "MEMBER",
          },
        },
      }).skipped,
    ).toBe(false);

    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "gordonpn",
        payload: {
          action: "edited",
          sender: { login: "gordonpn" },
          comment: {
            user: { login: "gordonpn" },
            author_association: "COLLABORATOR",
          },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "gordonpn",
        payload: {
          action: "edited",
          sender: { login: "gordonpn", type: "Organization" },
          comment: {
            user: { login: "gordonpn" },
            author_association: "COLLABORATOR",
          },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "stranger",
        payload: {
          action: "created",
          sender: { login: "stranger", type: "User" },
          comment: {
            user: { login: "stranger" },
            author_association: "CONTRIBUTOR",
          },
        },
      }).skipped,
    ).toBe(true);
  });

  it.each(["merge-verdict[bot]", "github-actions[bot]", "dependabot[bot]"])(
    "skips events triggered by %s",
    (botActor) => {
      const result = isSelfTriggeredEvent({
        eventName: "pull_request",
        actor: botActor,
        payload: { pull_request: { number: 12 } },
      });
      expect(result.skipped).toBe(true);
      expect(result.reason).toContain(botActor);
    },
  );

  it("skips non-dispatch events when payload.sender.login is a self bot", () => {
    const result = isSelfTriggeredEvent({
      eventName: "pull_request",
      actor: "octocat",
      payload: {
        sender: { login: "github-actions[bot]" },
      },
    });
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain("github-actions[bot]");
  });

  it("skips pull_request_review events authored by Merge Verdict or GitHub Actions bots", () => {
    const result = isSelfTriggeredEvent({
      eventName: "pull_request_review",
      actor: "octocat",
      payload: {
        repository: { full_name: "gordonpn/merge-verdict" },
        pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
        review: { user: { login: "merge-verdict[bot]" } },
      },
    });
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain("merge-verdict[bot]");

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "reviewer-human",
        payload: {
          action: "submitted",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          sender: { login: "reviewer-human", type: "User" },
          review: {
            user: { login: "reviewer-human", type: "User" },
            author_association: "COLLABORATOR",
          },
        },
      }).skipped,
    ).toBe(false);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "contributor-human",
        payload: {
          action: "submitted",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          sender: { login: "contributor-human", type: "User" },
          review: {
            user: { login: "contributor-human", type: "User" },
            author_association: "CONTRIBUTOR",
          },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "contributor-human",
        payload: {
          action: "edited",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          sender: { login: "contributor-human", type: "User" },
          review: {
            user: { login: "contributor-human", type: "User" },
            author_association: "NONE",
          },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "reviewer-human",
        payload: {
          action: "submitted",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          sender: { login: "other-user", type: "User" },
          review: {
            user: { login: "reviewer-human", type: "User" },
            author_association: "COLLABORATOR",
          },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "reviewer-human",
        payload: {
          action: "submitted",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          sender: { login: "reviewer-human", type: "User" },
          review: { user: { login: "reviewer-human", type: "User" } },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "gordonpn",
        payload: {
          action: "dismissed",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          sender: { login: "gordonpn", type: "User" },
          review: { user: { login: "reviewer-human", type: "User" }, author_association: "NONE" },
        },
      }).skipped,
    ).toBe(false);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "coderabbitai[bot]",
        payload: {
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          review: { user: { login: "coderabbitai[bot]" } },
        },
      }).skipped,
    ).toBe(false);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "unlisted-bot[bot]",
        payload: {
          review: { user: { login: "unlisted-bot[bot]" } },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "evil-app",
        payload: {
          review: { user: { login: "evil-app", type: "Bot" } },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "gordonpn",
        payload: {
          action: "dismissed",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          sender: { login: "gordonpn", type: "User" },
          review: { user: { login: "coderabbitai[bot]" } },
        },
      }).skipped,
    ).toBe(false);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "unlisted-relay[bot]",
        payload: {
          action: "dismissed",
          sender: { login: "unlisted-relay[bot]", type: "Bot" },
          review: { user: { login: "coderabbitai[bot]" } },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "coderabbitai[bot]",
        payload: {
          action: "edited",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          sender: { login: "coderabbitai[bot]", type: "Bot" },
          review: { user: { login: "coderabbitai[bot]" } },
        },
      }).skipped,
    ).toBe(false);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "coderabbitai[bot]",
        payload: {
          action: "submitted",
          sender: { login: "unlisted-relay[bot]", type: "Bot" },
          review: { user: { login: "coderabbitai[bot]" } },
        },
      }).skipped,
    ).toBe(true);

    const sameRepo = {
      repository: { full_name: "gordonpn/merge-verdict" },
      pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
    };
    const unlistedAuthor = isSelfTriggeredEvent({
      eventName: "pull_request_review",
      actor: "stranger[bot]",
      payload: {
        action: "submitted",
        ...sameRepo,
        review: { user: { login: "stranger[bot]", type: "Bot" } },
      },
    });
    expect(unlistedAuthor.skipped).toBe(true);
    expect(unlistedAuthor.reason).toContain('unlisted bot "stranger[bot]"');

    const actorMismatch = isSelfTriggeredEvent({
      eventName: "pull_request_review",
      actor: "unlisted-relay[bot]",
      payload: {
        action: "submitted",
        ...sameRepo,
        sender: { login: "coderabbitai[bot]", type: "Bot" },
        review: { user: { login: "coderabbitai[bot]", type: "Bot" } },
      },
    });
    expect(actorMismatch.skipped).toBe(true);
    expect(actorMismatch.reason).toContain(
      'actor "unlisted-relay[bot]" does not match reviewer bot "coderabbitai[bot]"',
    );
  });

  it("skips issue_comment events authored by bots, cross-author actors, or non-collaborators", () => {
    const result = isSelfTriggeredEvent({
      eventName: "issue_comment",
      actor: "octocat",
      payload: {
        comment: { user: { login: "github-actions[bot]" } },
      },
    });
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain("github-actions[bot]");

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review_comment",
        actor: "octocat",
        payload: {
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          sender: { login: "octocat", type: "User" },
          comment: { user: { login: "octocat" }, author_association: "COLLABORATOR" },
        },
      }).skipped,
    ).toBe(false);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review_comment",
        actor: "octocat",
        payload: {
          sender: { login: "octocat", type: "User" },
          comment: { user: { login: "reviewer-human" }, author_association: "COLLABORATOR" },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review_comment",
        actor: "octocat",
        payload: {
          comment: { user: { login: "reviewer-human" } },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "gordonpn",
        payload: {
          action: "deleted",
          sender: { login: "gordonpn", type: "User" },
          comment: {
            user: { login: "github-actions[bot]" },
            author_association: "COLLABORATOR",
          },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "gordonpn",
        payload: {
          action: "edited",
          sender: { login: "gordonpn", type: "User" },
          comment: {
            user: { login: "github-actions[bot]" },
            author_association: "COLLABORATOR",
          },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "",
        payload: {
          action: "deleted",
          comment: { user: { login: "github-actions[bot]" } },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review_comment",
        actor: "fork-contributor",
        payload: {
          action: "edited",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "fork-contributor/merge-verdict" } } },
          sender: { login: "fork-contributor" },
          comment: { user: { login: "github-actions[bot]" } },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "codecov-commenter",
        payload: {
          action: "created",
          sender: { login: "codecov-commenter", type: "Bot" },
          comment: { user: { login: "codecov-commenter" } },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "codecov[bot]",
        payload: {
          action: "created",
          sender: { login: "codecov[bot]", type: "Bot" },
          comment: { user: { login: "codecov[bot]" } },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "gordonpn",
        payload: {
          action: "dismissed",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          sender: { login: "gordonpn", type: "User" },
          review: { user: { login: "coderabbitai[bot]" } },
        },
      }).skipped,
    ).toBe(false);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "gordonpn",
        payload: {
          action: "dismissed",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "fork-contributor/merge-verdict" } } },
          sender: { login: "gordonpn", type: "User" },
          review: { user: { login: "coderabbitai[bot]" } },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "gordonpn",
        payload: {
          action: "dismissed",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: null } },
          sender: { login: "gordonpn", type: "User" },
          review: { user: { login: "coderabbitai[bot]" } },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review_comment",
        actor: "gordonpn",
        payload: {
          action: "created",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "fork-contributor/merge-verdict" } } },
          sender: { login: "gordonpn", type: "User" },
          comment: { user: { login: "gordonpn" }, author_association: "COLLABORATOR" },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review_comment",
        actor: "gordonpn",
        payload: {
          action: "created",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          sender: { login: "gordonpn", type: "User" },
          comment: { user: { login: "gordonpn" }, author_association: "COLLABORATOR" },
        },
      }).skipped,
    ).toBe(false);

    for (const reviewEvent of ["pull_request_review", "pull_request_review_comment"] as const) {
      expect(
        isSelfTriggeredEvent({
          eventName: reviewEvent,
          actor: "gordonpn",
          payload: {
            action: reviewEvent === "pull_request_review" ? "dismissed" : "created",
            repository: { full_name: "gordonpn/merge-verdict" },
            pull_request: { head: null },
            sender: { login: "gordonpn", type: "User" },
            ...(reviewEvent === "pull_request_review"
              ? { review: { user: { login: "coderabbitai[bot]" } } }
              : { comment: { user: { login: "gordonpn" }, author_association: "COLLABORATOR" } }),
          },
        }).skipped,
      ).toBe(true);

      expect(
        isSelfTriggeredEvent({
          eventName: reviewEvent,
          actor: "gordonpn",
          payload: {
            action: reviewEvent === "pull_request_review" ? "dismissed" : "created",
            repository: { full_name: "gordonpn/merge-verdict" },
            sender: { login: "gordonpn", type: "User" },
            ...(reviewEvent === "pull_request_review"
              ? { review: { user: { login: "coderabbitai[bot]" } } }
              : { comment: { user: { login: "gordonpn" }, author_association: "COLLABORATOR" } }),
          },
        }).skipped,
      ).toBe(true);

      expect(
        isSelfTriggeredEvent({
          eventName: reviewEvent,
          actor: "gordonpn",
          payload: {
            action: reviewEvent === "pull_request_review" ? "dismissed" : "created",
            pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
            sender: { login: "gordonpn", type: "User" },
            ...(reviewEvent === "pull_request_review"
              ? { review: { user: { login: "coderabbitai[bot]" } } }
              : { comment: { user: { login: "gordonpn" }, author_association: "COLLABORATOR" } }),
          },
        }).skipped,
      ).toBe(true);
    }

    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "gordonpn",
        payload: {
          action: "created",
          sender: { login: "gordonpn", type: "User" },
          comment: {
            user: { login: "gordonpn" },
            author_association: "COLLABORATOR",
          },
        },
      }).skipped,
    ).toBe(false);

    expect(
      isSelfTriggeredEvent({
        eventName: "issue_comment",
        actor: "stranger",
        payload: {
          action: "created",
          sender: { login: "stranger", type: "User" },
          comment: { user: { login: "stranger" }, author_association: "NONE" },
        },
      }).skipped,
    ).toBe(true);
  });

  it("skips check_run events matching the configured required check name while allowing unrelated checks", () => {
    const skippedResult = isSelfTriggeredEvent({
      eventName: "check_run",
      actor: "octocat",
      requiredCheckName: "Merge Verdict / policy",
      payload: {
        check_run: { name: "Merge Verdict / policy" },
      },
    });
    expect(skippedResult.skipped).toBe(true);
    expect(skippedResult.reason).toContain("Merge Verdict / policy");

    const mixedCaseSkipped = isSelfTriggeredEvent({
      eventName: "check_run",
      actor: "octocat",
      requiredCheckName: "Merge Verdict / policy",
      payload: {
        check_run: { name: "merge verdict / policy" },
      },
    });
    expect(mixedCaseSkipped.skipped).toBe(true);
    expect(mixedCaseSkipped.reason).toContain("merge verdict / policy");

    const allowedResult = isSelfTriggeredEvent({
      eventName: "check_run",
      actor: "octocat",
      requiredCheckName: "Merge Verdict / policy",
      payload: {
        check_run: { name: "ci" },
      },
    });
    expect(allowedResult.skipped).toBe(false);
  });

  it("skips check_run events for the merge-verdict check run", () => {
    const result = isSelfTriggeredEvent({
      eventName: "check_run",
      actor: "octocat",
      payload: {
        check_run: { name: "merge-verdict" },
      },
    });
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain("merge-verdict");

    const runnerCheckResult = isSelfTriggeredEvent({
      eventName: "check_run",
      actor: "octocat",
      payload: {
        check_run: { name: "runner / merge-verdict" },
      },
    });
    expect(runnerCheckResult.skipped).toBe(true);
    expect(runnerCheckResult.reason).toContain("runner / merge-verdict");
  });

  it("skips check_run events from the github-actions app to avoid duplicate workflow_run refreshes", () => {
    const result = isSelfTriggeredEvent({
      eventName: "check_run",
      actor: "octocat",
      payload: {
        check_run: {
          name: "ci / test",
          app: { slug: "github-actions" },
        },
      },
    });
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain(
      "from github-actions. Actions workflows refresh via workflow_run",
    );
  });

  it("skips check_run events from GitHub-Actions with mixed casing", () => {
    const result = isSelfTriggeredEvent({
      eventName: "check_run",
      actor: "octocat",
      payload: {
        check_run: {
          name: "ci / test",
          app: { slug: "GitHub-Actions" },
        },
      },
    });
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain(
      "from github-actions. Actions workflows refresh via workflow_run",
    );
  });

  it("allows non-self check_run events when app or app.slug is absent or non-app integration", () => {
    const noAppResult = isSelfTriggeredEvent({
      eventName: "check_run",
      actor: "octocat",
      payload: {
        check_run: {
          name: "custom-ci / test",
        },
      },
    });
    expect(noAppResult.skipped).toBe(false);

    const noAppSlugResult = isSelfTriggeredEvent({
      eventName: "check_run",
      actor: "octocat",
      payload: {
        check_run: {
          name: "custom-ci / test",
          app: { id: 123 },
        },
      },
    });
    expect(noAppSlugResult.skipped).toBe(false);

    const thirdPartyDisplayLoginResult = isSelfTriggeredEvent({
      eventName: "check_run",
      actor: "codecov-commenter",
      payload: {
        sender: { login: "codecov-commenter", type: "Bot" },
        check_run: {
          name: "codecov/patch",
          app: { slug: "codecov" },
        },
      },
    });
    expect(thirdPartyDisplayLoginResult.skipped).toBe(false);

    const mergeVerdictAppCheckResult = isSelfTriggeredEvent({
      eventName: "check_run",
      actor: "merge-verdict[bot]",
      payload: {
        sender: { login: "merge-verdict[bot]", type: "Bot" },
        check_run: {
          name: "Custom Policy Check",
          app: { slug: "merge-verdict" },
        },
      },
    });
    expect(mergeVerdictAppCheckResult.skipped).toBe(true);
    expect(mergeVerdictAppCheckResult.reason).toContain("from merge-verdict app");

    const unattributedBotSenderResult = isSelfTriggeredEvent({
      eventName: "check_run",
      actor: "unrelated[bot]",
      payload: {
        sender: { login: "unrelated[bot]", type: "Bot" },
        check_run: {
          name: "custom-ci / test",
        },
      },
    });
    expect(unattributedBotSenderResult.skipped).toBe(true);
    expect(unattributedBotSenderResult.reason).toContain("without an attributed app slug");

    const emptySlugBotSenderResult = isSelfTriggeredEvent({
      eventName: "check_run",
      actor: "unrelated[bot]",
      payload: {
        sender: { login: "unrelated[bot]", type: "Bot" },
        check_run: {
          name: "custom-ci / test",
          app: { slug: "" },
        },
      },
    });
    expect(emptySlugBotSenderResult.skipped).toBe(true);
    expect(emptySlugBotSenderResult.reason).toContain("without an attributed app slug");
  });

  it("allows pull_request_review events authored by third-party bot reviewers", () => {
    const result = isSelfTriggeredEvent({
      eventName: "pull_request_review",
      actor: "coderabbitai[bot]",
      payload: {
        repository: { full_name: "gordonpn/merge-verdict" },
        pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
        review: {
          user: { login: "coderabbitai[bot]" },
        },
      },
    });
    expect(result.skipped).toBe(false);
  });

  it("skips workflow_run events for merge-verdict while allowing parent CI workflows", () => {
    const selfRun = isSelfTriggeredEvent({
      eventName: "workflow_run",
      actor: "octocat",
      payload: {
        workflow_run: { name: "merge-verdict" },
      },
    });
    expect(selfRun.skipped).toBe(true);
    expect(selfRun.reason).toContain("merge-verdict");

    const selfJobRun = isSelfTriggeredEvent({
      eventName: "workflow_run",
      actor: "octocat",
      payload: {
        workflow_run: { name: "runner / merge-verdict" },
      },
    });
    expect(selfJobRun.skipped).toBe(true);
    expect(selfJobRun.reason).toContain("runner / merge-verdict");

    for (const name of ["ci", "coverage", "CodeQL", "DeepSeek Review", "PR-Agent"]) {
      const parentCiRun = isSelfTriggeredEvent({
        eventName: "workflow_run",
        actor: "octocat",
        payload: {
          repository: { full_name: "gordonpn/merge-verdict" },
          workflow_run: {
            name,
            head_repository: { full_name: "gordonpn/merge-verdict" },
          },
        },
      });
      expect(parentCiRun.skipped).toBe(false);
    }

    for (const mismatchedName of ["CI", "codeql", "pr-agent"]) {
      const mismatchedRun = isSelfTriggeredEvent({
        eventName: "workflow_run",
        actor: "octocat",
        payload: {
          repository: { full_name: "gordonpn/merge-verdict" },
          workflow_run: {
            name: mismatchedName,
            head_repository: { full_name: "gordonpn/merge-verdict" },
          },
        },
      });
      expect(mismatchedRun.skipped).toBe(true);
      expect(mismatchedRun.reason).toContain("Actions workflows must be allowlisted");
    }

    const unlistedRun = isSelfTriggeredEvent({
      eventName: "workflow_run",
      actor: "octocat",
      payload: {
        repository: { full_name: "gordonpn/merge-verdict" },
        workflow_run: {
          name: "deploy-docs",
          head_repository: { full_name: "gordonpn/merge-verdict" },
        },
      },
    });
    expect(unlistedRun.skipped).toBe(true);
    expect(unlistedRun.reason).toContain("Actions workflows must be allowlisted");

    const missingHeadRepoRun = isSelfTriggeredEvent({
      eventName: "workflow_run",
      actor: "octocat",
      payload: {
        repository: { full_name: "gordonpn/merge-verdict" },
        workflow_run: { name: "ci" },
      },
    });
    expect(missingHeadRepoRun.skipped).toBe(true);
    expect(missingHeadRepoRun.reason).toContain("from untrusted or fork repository");

    const forkRun = isSelfTriggeredEvent({
      eventName: "workflow_run",
      actor: "octocat",
      payload: {
        repository: { full_name: "gordonpn/merge-verdict" },
        workflow_run: {
          name: "ci",
          head_repository: { full_name: "attacker/merge-verdict" },
        },
      },
    });
    expect(forkRun.skipped).toBe(true);
    expect(forkRun.reason).toContain("from untrusted or fork repository");

    const missingPayloadRepoRun = isSelfTriggeredEvent({
      eventName: "workflow_run",
      actor: "octocat",
      payload: {
        workflow_run: {
          name: "ci",
          head_repository: { full_name: "gordonpn/merge-verdict" },
        },
      },
    });
    expect(missingPayloadRepoRun.skipped).toBe(true);
    expect(missingPayloadRepoRun.reason).toContain("from untrusted or fork repository");

    const customAllowed = new Set(["CI", "PR Gate", "merge-verdict", "runner / merge-verdict"]);
    expect(
      isSelfTriggeredEvent({
        eventName: "workflow_run",
        actor: "octocat",
        allowedWorkflowNames: customAllowed,
        currentWorkflowName: "PR Gate",
        payload: {
          repository: { full_name: "acme/service" },
          workflow_run: {
            name: "CI",
            head_repository: { full_name: "acme/service" },
          },
        },
      }).skipped,
    ).toBe(false);

    for (const blockedName of [
      "ci",
      "coverage",
      "PR Gate",
      "pr gate",
      "merge-verdict",
      "runner / merge-verdict",
    ]) {
      const customBlocked = isSelfTriggeredEvent({
        eventName: "workflow_run",
        actor: "octocat",
        allowedWorkflowNames: customAllowed,
        currentWorkflowName: "PR Gate",
        payload: {
          repository: { full_name: "acme/service" },
          workflow_run: {
            name: blockedName,
            head_repository: { full_name: "acme/service" },
          },
        },
      });
      expect(customBlocked.skipped).toBe(true);
      if (blockedName.toLowerCase() === "pr gate" || blockedName === "merge-verdict") {
        expect(customBlocked.reason).toContain("self workflow");
      }
    }
  });

  it("skips plain-login bots without [bot] suffix on interactive events", () => {
    for (const botLogin of [
      "renovate",
      "dependabot",
      "snyk-bot",
      "codecov-commenter",
      "greenkeeper",
    ]) {
      expect(
        isSelfTriggeredEvent({
          eventName: "issue_comment",
          actor: botLogin,
          payload: {
            action: "edited",
            sender: { login: botLogin, type: "User", author_association: "COLLABORATOR" },
            comment: { user: { login: "github-actions[bot]" } },
          },
        }).skipped,
      ).toBe(true);
    }
  });

  it("rejects an unlisted bot sender even when the review author is human", () => {
    const result = isSelfTriggeredEvent({
      eventName: "pull_request_review",
      actor: "octocat",
      payload: {
        repository: { full_name: "gordonpn/merge-verdict" },
        pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
        review: { user: { login: "octocat", type: "User" } },
        sender: { login: "unlisted[bot]", type: "Bot" },
      },
    });

    expect(result).toEqual({
      skipped: true,
      reason: 'Ignored pull_request_review event triggered by unlisted bot actor "unlisted[bot]".',
    });

    for (const reviewAuthor of [
      { login: "coderabbitai[bot]", type: "Bot" },
      { login: "reviewer-human", type: "User" },
    ] as const) {
      expect(
        isSelfTriggeredEvent({
          eventName: "pull_request_review",
          actor: "gordonpn",
          payload: {
            action: "dismissed",
            repository: { full_name: "gordonpn/merge-verdict" },
            pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
            sender: { login: "gordonpn" },
            review: { user: reviewAuthor },
          },
        }).skipped,
      ).toBe(true);

      expect(
        isSelfTriggeredEvent({
          eventName: "pull_request_review",
          actor: "unlisted-relay",
          payload: {
            action: "dismissed",
            repository: { full_name: "gordonpn/merge-verdict" },
            pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
            sender: { login: "unlisted-relay", type: "Bot" },
            review: { user: reviewAuthor },
          },
        }).skipped,
      ).toBe(true);
    }

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "coderabbitai[bot]",
        payload: {
          action: "dismissed",
          repository: { full_name: "gordonpn/merge-verdict" },
          pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
          sender: { login: "coderabbitai[bot]", type: "Bot" },
          review: { user: { login: "coderabbitai[bot]", type: "Bot" } },
        },
      }).skipped,
    ).toBe(true);
  });

  it("rejects a bot actor even when the comment sender is a collaborator", () => {
    const result = isSelfTriggeredEvent({
      eventName: "issue_comment",
      actor: "unlisted[bot]",
      payload: {
        action: "created",
        sender: { login: "octocat", type: "User" },
        comment: { user: { login: "octocat" }, author_association: "COLLABORATOR" },
      },
    });

    expect(result).toEqual({
      skipped: true,
      reason: 'Ignored issue_comment event triggered by bot actor "unlisted[bot]".',
    });
  });

  it("allows human-triggered workflow_dispatch and third-party check_run events", () => {
    expect(
      isSelfTriggeredEvent({
        eventName: "workflow_dispatch",
        actor: "gordonpn",
        payload: { inputs: { pull_request_number: "13" } },
      }),
    ).toEqual({ skipped: false, reason: null });

    expect(
      isSelfTriggeredEvent({
        eventName: "check_run",
        actor: "coderabbitai[bot]",
        payload: { check_run: { name: "CodeRabbit" } },
      }),
    ).toEqual({ skipped: false, reason: null });
  });

  it("admits bare allowlisted reviewer logins only when marked Bot and enforces collaborator rules on User accounts", () => {
    const sameRepo = {
      repository: { full_name: "gordonpn/merge-verdict" },
      pull_request: { head: { repo: { full_name: "gordonpn/merge-verdict" } } },
    };

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "coderabbitai",
        payload: {
          action: "submitted",
          ...sameRepo,
          sender: { login: "coderabbitai", type: "Bot" },
          review: { user: { login: "coderabbitai", type: "Bot" } },
        },
      }),
    ).toEqual({ skipped: false, reason: null });

    for (const userType of ["User", undefined] as const) {
      const nonCollaboratorBareUser = isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "coderabbitai",
        payload: {
          action: "submitted",
          ...sameRepo,
          sender: { login: "coderabbitai", type: "User" },
          review: {
            author_association: "NONE",
            user: { login: "coderabbitai", ...(userType ? { type: userType } : {}) },
          },
        },
      });
      expect(nonCollaboratorBareUser.skipped).toBe(true);
      expect(nonCollaboratorBareUser.reason).toContain("non-collaborator");
    }

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "coderabbitai[bot]",
        payload: {
          action: "dismissed",
          ...sameRepo,
          sender: { login: "coderabbitai[bot]", type: "Bot" },
          review: { user: { login: "coderabbitai[bot]", type: "Bot" } },
        },
      }).skipped,
    ).toBe(true);

    expect(
      isSelfTriggeredEvent({
        eventName: "pull_request_review",
        actor: "coderabbitai",
        payload: {
          action: "dismissed",
          ...sameRepo,
          sender: { login: "coderabbitai", type: "Bot" },
          review: { user: { login: "coderabbitai", type: "Bot" } },
        },
      }).skipped,
    ).toBe(true);
  });

  it("admits allowlisted workflow_run and attributed third-party check_run completions from self-bot actors", () => {
    for (const botIdentity of ["github-actions[bot]", "dependabot[bot]"] as const) {
      expect(
        isSelfTriggeredEvent({
          eventName: "workflow_run",
          actor: botIdentity,
          payload: {
            repository: { full_name: "gordonpn/merge-verdict" },
            sender: { login: botIdentity, type: "Bot" },
            workflow_run: {
              name: "ci",
              head_repository: { full_name: "gordonpn/merge-verdict" },
            },
          },
        }),
      ).toEqual({ skipped: false, reason: null });

      expect(
        isSelfTriggeredEvent({
          eventName: "check_run",
          actor: botIdentity,
          payload: {
            sender: { login: botIdentity, type: "Bot" },
            check_run: {
              name: "codecov/patch",
              app: { slug: "codecov" },
            },
          },
        }),
      ).toEqual({ skipped: false, reason: null });
    }
  });
});

describe("runAction end-to-end orchestration", () => {
  let tempDir: string;
  let outputFile: string;
  let summaryFile: string;
  let eventFile: string;
  const fixedNow = () => new Date("2026-11-14T16:00:00.000Z");

  beforeEach(() => {
    process.exitCode = 0;
    tempDir = mkdtempSync(join(tmpdir(), "merge-verdict-run-action-"));
    outputFile = join(tempDir, "github_output.txt");
    summaryFile = join(tempDir, "step_summary.md");
    eventFile = join(tempDir, "event.json");
    writeFileSync(eventFile, JSON.stringify({ pull_request: { number: 42 } }), "utf8");
  });

  afterEach(() => {
    process.exitCode = 0;
    rmSync(tempDir, { recursive: true, force: true });
  });

  function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      GITHUB_REPOSITORY: "gordonpn/merge-verdict",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_ACTOR: "octocat",
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      "INPUT_GITHUB-TOKEN": "test-token",
      ...overrides,
    };
  }

  it("evaluates the API PR head under pull_request_target even when GITHUB_SHA is the base", async () => {
    const fixture = createPullRequestFixture({ isFork: true });
    const collectPullRequest = vi.fn().mockResolvedValue(fixture);
    const result = await runAction({
      env: baseEnv({ GITHUB_EVENT_NAME: "pull_request_target", GITHUB_SHA: fixture.baseSha }),
      collector: { collectPullRequest },
      codeEvidenceSatisfied: true,
    });
    expect(result.headSha).toBe(fixture.headSha);
    expect(result.snapshot?.headSha).toBe(fixture.headSha);
    expect(result.snapshot?.baseSha).toBe(fixture.baseSha);
    expect(collectPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ pullRequestNumber: 42 }),
    );
  });

  it("refreshes a fork PR after a same-author collaborator comment without sender.author_association", async () => {
    const action = "created";
    const fixture = createPullRequestFixture({ isFork: true });
    const collectPullRequest = vi.fn().mockResolvedValue(fixture);
    const checks = createChecksFixture();
    writeFileSync(
      eventFile,
      JSON.stringify({
        action,
        repository: { full_name: fixture.repository },
        issue: {
          number: fixture.pullRequestNumber,
          pull_request: {
            url: "https://api.github.com/repos/gordonpn/merge-verdict/pulls/42",
            html_url: "https://github.com/gordonpn/merge-verdict/pull/42",
          },
        },
        sender: {
          login: "maintainer",
          type: "User",
        },
        comment: {
          user: { login: "maintainer", type: "User" },
          author_association: "COLLABORATOR",
        },
      }),
    );

    const result = await runAction({
      env: baseEnv({
        GITHUB_EVENT_NAME: "issue_comment",
        GITHUB_ACTOR: "maintainer",
        GITHUB_SHA: fixture.baseSha,
      }),
      collector: { collectPullRequest },
      checksClient: checks.client,
      codeEvidenceSatisfied: true,
    });

    expect(result.verdict).toBe("PASS");
    expect(result.headSha).toBe(fixture.headSha);
    expect(result.snapshot?.baseSha).toBe(fixture.baseSha);
    expect(collectPullRequest).toHaveBeenCalledWith({
      owner: "gordonpn",
      repo: "merge-verdict",
      pullRequestNumber: fixture.pullRequestNumber,
      configPath: ".github/merge-verdict.yml",
    });
    expect(checks.client.getHeadSha).toHaveBeenCalledWith({
      owner: "gordonpn",
      repo: "merge-verdict",
      pullNumber: fixture.pullRequestNumber,
    });
    expect(checks.createCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({ headSha: fixture.headSha, conclusion: "success" }),
    );
  });

  it("skips human edits to bot comments to prevent evidence alteration", async () => {
    const fixture = createPullRequestFixture({ isFork: true });
    const collectPullRequest = vi.fn().mockResolvedValue(fixture);
    const checks = createChecksFixture();
    writeFileSync(
      eventFile,
      JSON.stringify({
        action: "edited",
        repository: { full_name: fixture.repository },
        issue: {
          number: fixture.pullRequestNumber,
          pull_request: {
            url: "https://api.github.com/repos/gordonpn/merge-verdict/pulls/42",
            html_url: "https://github.com/gordonpn/merge-verdict/pull/42",
          },
        },
        sender: {
          login: "maintainer",
          type: "User",
          author_association: "COLLABORATOR",
        },
        comment: {
          user: { login: "github-actions[bot]" },
          author_association: "COLLABORATOR",
        },
      }),
    );

    const result = await runAction({
      env: baseEnv({
        GITHUB_EVENT_NAME: "issue_comment",
        GITHUB_ACTOR: "maintainer",
        GITHUB_SHA: fixture.baseSha,
      }),
      collector: { collectPullRequest },
      checksClient: checks.client,
      codeEvidenceSatisfied: true,
    });

    expect(result.skipped).toBe(true);
    expect(result.verdict).toBe("SKIPPED_SELF_EVENT");
    expect(collectPullRequest).not.toHaveBeenCalled();
  });

  it.each(["neutral", "skipped"] as const)(
    "permits a protected policy's explicit %s check conclusion",
    async (conclusion) => {
      const original = createPullRequestFixture();
      const fixture = createPullRequestFixture({
        policyContent:
          "required_checks: [ci_test]\npermitted_check_conclusions:\n  ci_test: [" +
          conclusion +
          "]",
        checkRuns: original.checkRuns.map((run) => ({ ...run, name: "ci_test", conclusion })),
      });
      const result = await runAction({
        env: baseEnv(),
        collector: { collectPullRequest: vi.fn().mockResolvedValue(fixture) },
        codeEvidenceSatisfied: true,
      });
      expect(result.verdict).toBe("PASS");
    },
  );

  it.each([
    [undefined, "MEDIUM", "FAIL"],
    ["HIGH", "MEDIUM", "PASS"],
    ["MEDIUM", "MEDIUM", "FAIL"],
    [undefined, "LOW", "PASS"],
    ["LOW", "LOW", "FAIL"],
  ] as const)(
    "applies protected severity %s to %s findings",
    async (threshold, severity, verdict) => {
      const fixture = createPullRequestFixture({
        policyContent:
          "allow_advisory_exemptions: true" +
          (threshold ? `\nblocking_severity_threshold: ${threshold}` : ""),
      });
      const result = await runAction({
        env: baseEnv(),
        collector: { collectPullRequest: vi.fn().mockResolvedValue(fixture) },
        codeEvidenceSatisfied: true,
        normalizers: [
          {
            reviewerId: "test",
            reviewerName: "Test",
            normalize: ({ headSha }) => ({
              reviewerId: "test",
              reviewerName: "Test",
              status: "COMPLETED",
              evaluatedCommitSha: headSha,
              isFresh: true,
              verdict: "COMMENTED",
              checkRunConclusion: null,
              findings: [
                {
                  id: "finding",
                  reviewerId: "test",
                  title: "Advisory",
                  description: "",
                  severity,
                  isBlocking: false,
                  isResolved: false,
                },
              ],
            }),
          },
        ],
      });
      expect(result.verdict).toBe(verdict);
    },
  );

  it("terminates with exit code 0 and SKIPPED_SELF_EVENT when self-triggered", async () => {
    const collectPullRequest = vi.fn();
    const collector: PullRequestCollector = { collectPullRequest };

    const result = await runAction({
      env: baseEnv({ GITHUB_ACTOR: "merge-verdict[bot]" }),
      collector,
      now: fixedNow,
    });

    expect(result.verdict).toBe("SKIPPED_SELF_EVENT");
    expect(result.skipped).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(collectPullRequest).not.toHaveBeenCalled();

    const outputs = parseGitHubOutputFile(readFileSync(outputFile, "utf8"));
    expect(outputs.verdict).toBe("SKIPPED_SELF_EVENT");
    expect(outputs.summary).toContain("merge-verdict[bot]");
    expect(readFileSync(summaryFile, "utf8")).toContain("SKIPPED_SELF_EVENT");
  });

  it("does not publish when the PR no longer matches its queued head", async () => {
    const checks = createChecksFixture();
    const collectPullRequest = vi.fn();

    const result = await runAction({
      env: baseEnv({ MERGE_VERDICT_LOCKED_HEAD_SHA: "f".repeat(40) }),
      collector: { collectPullRequest },
      checksClient: checks.client,
      now: fixedNow,
    });

    expect(result.verdict).toBe("ERROR");
    expect(collectPullRequest).not.toHaveBeenCalled();
    expect(checks.createCheckRun).not.toHaveBeenCalled();
    expect(checks.updateCheckRun).not.toHaveBeenCalled();
  });

  it("does not publish when collection observes a different head from the locked head", async () => {
    const checks = createChecksFixture();
    const collectPullRequest = vi
      .fn()
      .mockResolvedValue(createPullRequestFixture({ headSha: "f".repeat(40) }));

    const result = await runAction({
      env: baseEnv({ MERGE_VERDICT_LOCKED_HEAD_SHA: createPullRequestFixture().headSha }),
      collector: { collectPullRequest },
      checksClient: checks.client,
      now: fixedNow,
    });

    expect(result.verdict).toBe("ERROR");
    expect(collectPullRequest).toHaveBeenCalledOnce();
    expect(checks.createCheckRun).not.toHaveBeenCalled();
    expect(checks.updateCheckRun).not.toHaveBeenCalled();
  });

  it.each(["merge-verdict", "custom-verdict"])(
    "publishes %s on the evaluated SHA",
    async (name) => {
      const checks = createChecksFixture();
      const fixture = createPullRequestFixture();
      const configured = createPullRequestFixture({
        policyContent: fixture.policyContent.replace(
          "required_check: merge-verdict",
          `required_check: ${name}`,
        ),
      });
      const result = await runAction({
        env: baseEnv(),
        collector: { collectPullRequest: vi.fn().mockResolvedValue(configured) },
        checksClient: checks.client,
        codeEvidenceSatisfied: true,
        now: fixedNow,
      });
      expect(result.verdict).toBe("PASS");
      expect(checks.createCheckRun).toHaveBeenCalledWith(
        expect.objectContaining({
          name,
          headSha: createPullRequestFixture().headSha,
          status: "completed",
          conclusion: "success",
        }),
      );
    },
  );

  it.each([
    ["PENDING", "in_progress", null],
    ["FAIL", "completed", "failure"],
    ["ERROR", "completed", "failure"],
    ["STALE", "completed", "action_required"],
  ] as const)(
    "publishes %s as a blocking or pending check",
    async (verdict, status, conclusion) => {
      const checks = createChecksFixture();
      const fixture = createPullRequestFixture();
      const changed = createPullRequestFixture({ policyVersion: "changed" });
      const collector = { collectPullRequest: vi.fn().mockResolvedValue(fixture) };
      if (verdict === "PENDING")
        collector.collectPullRequest.mockResolvedValue(
          createPullRequestFixture({
            checkRuns: fixture.checkRuns.map((run) => ({
              ...run,
              status: "in_progress",
              conclusion: null,
            })),
          }),
        );
      if (verdict === "ERROR")
        collector.collectPullRequest
          .mockResolvedValueOnce(fixture)
          .mockRejectedValueOnce(new Error("collection failed"));
      if (verdict === "STALE")
        collector.collectPullRequest.mockResolvedValueOnce(fixture).mockResolvedValueOnce(changed);
      const result = await runAction({
        env: baseEnv(),
        collector,
        checksClient: checks.client,
        codeEvidenceSatisfied: verdict !== "FAIL",
        now: fixedNow,
      });
      expect(result.verdict).toBe(verdict);
      expect(checks.createCheckRun).toHaveBeenCalledWith(
        expect.objectContaining({ headSha: fixture.headSha, status, conclusion }),
      );
    },
  );

  it("rejects publication and marks verdict STALE when head SHA drifts before publish", async () => {
    const checks = createChecksFixture();
    const fixture = createPullRequestFixture();
    const driftedSha = "b".repeat(40);
    const driftedFixture = createPullRequestFixture({ headSha: driftedSha });
    const collector = {
      collectPullRequest: vi
        .fn()
        .mockResolvedValueOnce(fixture)
        .mockResolvedValueOnce(driftedFixture),
    };
    const result = await runAction({
      env: baseEnv(),
      collector,
      checksClient: checks.client,
      codeEvidenceSatisfied: true,
      now: fixedNow,
    });
    expect(result.verdict).toBe("STALE");
    expect(checks.createCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({
        headSha: fixture.headSha,
        status: "completed",
        conclusion: "action_required",
      }),
    );
  });

  it("revalidates immediately before publication and updates only the owned run on repeated execution", async () => {
    const checks = createChecksFixture();
    const fixture = createPullRequestFixture();
    const collector = { collectPullRequest: vi.fn().mockResolvedValue(fixture) };
    const options = {
      env: baseEnv(),
      collector,
      checksClient: checks.client,
      codeEvidenceSatisfied: true,
      now: fixedNow,
    };
    await runAction(options);
    vi.mocked(checks.client.listCheckRunsForRef).mockResolvedValue([
      {
        id: 1,
        name: "merge-verdict",
        headSha: fixture.headSha,
        status: "completed",
        conclusion: "success",
        htmlUrl: "",
        externalId: `merge-verdict:${fixture.headSha}`,
      },
      {
        id: 99,
        name: "merge-verdict",
        headSha: fixture.headSha,
        status: "completed",
        conclusion: "success",
        htmlUrl: "",
        externalId: "other-app",
      },
    ]);
    await runAction(options);
    expect(checks.createCheckRun).toHaveBeenCalledTimes(1);
    expect(checks.updateCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({ checkRunId: 1, conclusion: "success" }),
    );
    collector.collectPullRequest
      .mockResolvedValueOnce(fixture)
      .mockResolvedValueOnce(fixture)
      .mockResolvedValueOnce(createPullRequestFixture({ policyVersion: "changed" }));
    const stale = await runAction(options);
    expect(stale.verdict).toBe("STALE");
    expect(checks.updateCheckRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ checkRunId: 1, conclusion: "action_required" }),
    );
  });

  it("invalidates a previous passing check when final freshness collection fails", async () => {
    const checks = createChecksFixture();
    const fixture = createPullRequestFixture();
    vi.mocked(checks.client.listCheckRunsForRef).mockResolvedValue([
      {
        id: 1,
        name: "merge-verdict",
        headSha: fixture.headSha,
        status: "completed",
        conclusion: "success",
        htmlUrl: "",
        externalId: `merge-verdict:${fixture.headSha}`,
      },
    ]);
    const collector = {
      collectPullRequest: vi
        .fn()
        .mockResolvedValueOnce(fixture)
        .mockResolvedValueOnce(fixture)
        .mockRejectedValueOnce(new Error("final freshness collection failed")),
    };
    const result = await runAction({
      env: baseEnv(),
      collector,
      checksClient: checks.client,
      codeEvidenceSatisfied: true,
      now: fixedNow,
    });
    expect(result.verdict).toBe("ERROR");
    expect(result.exitCode).toBe(1);
    expect(checks.updateCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({
        checkRunId: 1,
        status: "completed",
        conclusion: "failure",
      }),
    );
    expect(checks.createCheckRun).not.toHaveBeenCalled();
  });

  it("fails the Action when publication fails even when fail-fast is disabled", async () => {
    const checks = createChecksFixture();
    checks.createCheckRun.mockRejectedValue(new Error("permission denied"));
    const result = await runAction({
      env: baseEnv(),
      collector: { collectPullRequest: vi.fn().mockResolvedValue(createPullRequestFixture()) },
      checksClient: checks.client,
      codeEvidenceSatisfied: true,
      now: fixedNow,
    });
    expect(result.verdict).toBe("ERROR");
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("Check publication failed");
    expect(parseGitHubOutputFile(readFileSync(outputFile, "utf8")).verdict).toBe("ERROR");
  });

  it("publishes a blocking error under the configured name after publication fails", async () => {
    const checks = createChecksFixture();
    checks.createCheckRun.mockRejectedValueOnce(new Error("temporary publication failure"));
    const fixture = createPullRequestFixture({
      policyContent: "approval:\n  required_check: custom-verdict\n",
    });

    const result = await runAction({
      env: baseEnv(),
      collector: { collectPullRequest: vi.fn().mockResolvedValue(fixture) },
      checksClient: checks.client,
      codeEvidenceSatisfied: true,
      now: fixedNow,
    });

    expect(result.verdict).toBe("ERROR");
    expect(checks.createCheckRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "custom-verdict", conclusion: "failure" }),
    );
  });

  it("publishes bounded pre-snapshot errors using only an authenticated target head", async () => {
    const checks = createChecksFixture();
    const result = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi
          .fn()
          .mockRejectedValue(new Error(`ghp_secret123 ${"x".repeat(5000)}`)),
      },
      checksClient: checks.client,
      now: fixedNow,
    });
    expect(result.verdict).toBe("ERROR");
    expect(checks.createCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({
        headSha: createPullRequestFixture().headSha,
        conclusion: "failure",
      }),
    );
    const published = checks.createCheckRun.mock.calls[0]?.[0];
    expect(published?.output.text).not.toContain("ghp_secret123");
    expect(published?.output.text.length).toBeLessThan(3000);
    expect(published?.output.summary.length).toBeLessThan(400);
  });

  it("uses the checks-client factory and blocks policy errors even if error-publication head lookup fails", async () => {
    const checks = createChecksFixture();
    vi.mocked(checks.client.getHeadSha)
      .mockResolvedValueOnce(createPullRequestFixture().headSha)
      .mockRejectedValueOnce(new Error("lookup failed"));
    const createChecksClient = vi.fn().mockReturnValue(checks.client);
    const result = await executeAction({
      env: baseEnv(),
      createChecksClient,
      collector: { collectPullRequest: vi.fn().mockRejectedValue(new Error("policy unavailable")) },
      now: fixedNow,
    });
    expect(result.verdict).toBe("ERROR");
    expect(createChecksClient).toHaveBeenCalledWith("test-token");
    expect(checks.createCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({
        headSha: createPullRequestFixture().headSha,
        conclusion: "failure",
      }),
    );
  });

  it("authenticates the default Octokit client before trusting the publication head", async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ head: { sha: "invalid" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    try {
      const collectPullRequest = vi.fn();
      const result = await executeAction({
        env: baseEnv(),
        collector: { collectPullRequest },
        now: fixedNow,
      });
      expect(result.verdict).toBe("ERROR");
      expect(result.summary).toContain("valid head SHA");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(collectPullRequest).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses malformed authenticated head SHAs before collection or publication", async () => {
    const checks = createChecksFixture();
    vi.mocked(checks.client.getHeadSha).mockResolvedValue("invalid");
    const collectPullRequest = vi.fn();
    const result = await runAction({
      env: baseEnv(),
      checksClient: checks.client,
      collector: { collectPullRequest },
      now: fixedNow,
    });
    expect(result.verdict).toBe("ERROR");
    expect(result.summary).toContain("valid head SHA");
    expect(collectPullRequest).not.toHaveBeenCalled();
    expect(checks.createCheckRun).not.toHaveBeenCalled();
  });

  it("retains collection and error-publication diagnostics when the blocking write fails", async () => {
    const checks = createChecksFixture();
    checks.createCheckRun.mockRejectedValue(new Error("checks unavailable"));
    const result = await runAction({
      env: baseEnv(),
      checksClient: checks.client,
      collector: { collectPullRequest: vi.fn().mockRejectedValue(new Error("policy unavailable")) },
      now: fixedNow,
    });
    expect(result.verdict).toBe("ERROR");
    expect(result.summary).toContain("policy unavailable");
    expect(result.summary).toContain("Check publication failed: checks unavailable");
  });

  it("does not publish when authenticated head resolution fails or only payload repository exists", async () => {
    const checks = createChecksFixture();
    vi.mocked(checks.client.getHeadSha).mockRejectedValue(new Error("not found"));
    await runAction({ env: baseEnv(), checksClient: checks.client, now: fixedNow });
    expect(checks.createCheckRun).not.toHaveBeenCalled();
    writeFileSync(
      eventFile,
      JSON.stringify({
        repository: { full_name: "attacker/repo" },
        pull_request: { number: 42, head: { sha: createPullRequestFixture().headSha } },
      }),
    );
    vi.mocked(checks.client.getHeadSha).mockClear();
    await runAction({
      env: baseEnv({ GITHUB_REPOSITORY: "" }),
      checksClient: checks.client,
      now: fixedNow,
    });
    expect(checks.client.getHeadSha).not.toHaveBeenCalled();
    expect(checks.createCheckRun).not.toHaveBeenCalled();
  });

  it("evaluates a passing pull request and writes PASS outputs and step summary metadata", async () => {
    const fixture = createPullRequestFixture();
    const collectPullRequest = vi.fn().mockResolvedValue(fixture);
    const createCollector = vi.fn().mockReturnValue({ collectPullRequest });

    const result = await runAction({
      env: baseEnv(),
      createCollector,
      codeEvidenceSatisfied: true,
    });

    expect(result.verdict).toBe("PASS");
    expect(result.exitCode).toBe(0);
    expect(result.headSha).toBe(fixture.headSha);
    expect(result.riskTier?.tier).toBe("low");
    expect(result.riskTier?.canAutoApprove).toBe(true);
    expect(createCollector).toHaveBeenCalledWith("test-token");
    expect(collectPullRequest).toHaveBeenCalledTimes(3);

    const outputs = parseGitHubOutputFile(readFileSync(outputFile, "utf8"));
    expect(outputs.verdict).toBe("PASS");
    expect(outputs.summary).toContain("PASS:");

    const stepSummary = readFileSync(summaryFile, "utf8");
    expect(stepSummary).toContain("# Merge Verdict: PASS");
    expect(stepSummary).toContain(`Engine version: \`${VERSION}\``);
    expect(stepSummary).toContain(`Evaluated head SHA: \`${fixture.headSha}\``);
    expect(stepSummary).toContain("Path risk tier: `low`");
    expect(stepSummary).toContain("All 8 policy conditions were satisfied.");
  });

  it("returns PENDING with exit code 0 when a required CI check is still in progress", async () => {
    const fixture = createPullRequestFixture({
      checkRuns: [
        {
          id: 102,
          name: "ci / test",
          status: "in_progress",
          conclusion: null,
          commitSha: "fae800c4bf2c14072460e4b2a1790f29c96385a9",
          detailsUrl: "https://github.com/gordonpn/merge-verdict/runs/102",
          output: { title: "Running", summary: null, text: null },
          startedAt: "2026-11-14T12:00:00Z",
          completedAt: null,
        },
      ],
    });
    const collector: PullRequestCollector = {
      collectPullRequest: vi.fn().mockResolvedValue(fixture),
    };

    const result = await runAction({
      env: baseEnv({ "INPUT_FAIL-FAST": "true" }),
      collector,
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });

    expect(result.verdict).toBe("PENDING");
    expect(result.exitCode).toBe(0);
    expect(result.evaluation?.reasons).toEqual([
      expect.objectContaining({
        condition: 1,
        outcome: "PENDING",
        code: "CHECK_INCOMPLETE",
        subject: "ci / test",
      }),
    ]);
  });

  it("evaluates unresolved review threads and semantic verification requirements", async () => {
    const fixture = createPullRequestFixture({
      changedFilePaths: ["src/unknown.ts"],
      reviewThreads: [
        {
          id: "PRRT_unresolved_1",
          isResolved: false,
          resolvedByLogin: null,
          isOutdated: false,
          path: "src/unknown.ts",
          line: 10,
          originalLine: 10,
          comments: [],
        },
      ],
      policyContent: ["semantic_verification:", "  enabled: true"].join("\n"),
    });
    const collector: PullRequestCollector = {
      collectPullRequest: vi.fn().mockResolvedValue(fixture),
    };

    const result = await runAction({
      env: baseEnv(),
      collector,
      now: fixedNow,
      normalizers: [],
    });

    expect(result.verdict).toBe("FAIL");
    expect(result.riskTier?.tier).toBeNull();
    expect(result.evaluation?.reasons).toContainEqual(
      expect.objectContaining({
        condition: 3,
        outcome: "FAIL",
        code: "UNCLASSIFIED_UNRESOLVED_THREADS",
        subject: "PRRT_unresolved_1",
      }),
    );
  });

  it("returns FAIL when a required check fails and respects fail-fast", async () => {
    const fixture = createPullRequestFixture({
      checkRuns: [
        {
          id: 103,
          name: "ci / test",
          status: "completed",
          conclusion: "failure",
          commitSha: "fae800c4bf2c14072460e4b2a1790f29c96385a9",
          detailsUrl: "https://github.com/gordonpn/merge-verdict/runs/103",
          output: { title: "Failed", summary: "1 test failed", text: null },
          startedAt: "2026-11-14T12:00:00Z",
          completedAt: "2026-11-14T12:02:00Z",
        },
      ],
    });
    const collector: PullRequestCollector = {
      collectPullRequest: vi.fn().mockResolvedValue(fixture),
    };

    const nonBlockingRun = await runAction({
      env: baseEnv({ "INPUT_FAIL-FAST": "false" }),
      collector,
      now: fixedNow,
    });
    expect(nonBlockingRun.verdict).toBe("FAIL");
    expect(nonBlockingRun.exitCode).toBe(0);

    const failFastRun = await runAction({
      env: baseEnv({ "INPUT_FAIL-FAST": "true" }),
      collector,
      now: fixedNow,
    });
    expect(failFastRun.verdict).toBe("FAIL");
    expect(failFastRun.exitCode).toBe(1);
    expect(process.exitCode).toBe(1);
  });

  it.each(["conversation", "thread"])(
    "rejects PASS after a same-SHA %s comment edit",
    async (kind) => {
      const comment = {
        id: "comment",
        authorLogin: "octocat",
        body: "original",
        bodyDigest: "original-digest",
        createdAt: "2026-11-14T12:00:00Z",
        updatedAt: "2026-11-14T12:00:00Z",
        path: null,
        line: null,
        originalLine: null,
        commitSha: null,
      };
      const fixture = createPullRequestFixture(
        kind === "conversation"
          ? {
              conversationComments: [{ ...comment, id: 55 }],
            }
          : {
              reviewThreads: [
                {
                  id: "thread",
                  isResolved: true,
                  resolvedByLogin: "octocat",
                  isOutdated: false,
                  path: null,
                  line: null,
                  originalLine: null,
                  comments: [comment],
                },
              ],
            },
      );
      const edited = {
        ...comment,
        body: "edited",
        bodyDigest: "edited-digest",
        updatedAt: "2026-11-14T12:01:00Z",
      };
      const latest = {
        ...fixture,
        ...(kind === "conversation"
          ? { conversationComments: [{ ...edited, id: 55 }] }
          : {
              reviewThreads: fixture.reviewThreads.map((thread) => ({
                ...thread,
                comments: [edited],
              })),
            }),
      };
      const collector = {
        collectPullRequest: vi.fn().mockResolvedValueOnce(fixture).mockResolvedValueOnce(latest),
      };
      const result = await runAction({ env: baseEnv(), collector, now: fixedNow });
      expect(result.verdict).toBe("STALE");
    },
  );

  it("returns STALE when the final snapshot head SHA mutates during evaluation", async () => {
    const initialFixture = createPullRequestFixture();
    const mutatedFixture = createPullRequestFixture({
      headSha: "1111111111111111111111111111111111111111",
      evaluationSha: "1111111111111111111111111111111111111111",
    });
    const collector: PullRequestCollector = {
      collectPullRequest: vi
        .fn()
        .mockResolvedValueOnce(initialFixture)
        .mockResolvedValueOnce(mutatedFixture),
    };

    const result = await runAction({
      env: baseEnv({ "INPUT_FAIL-FAST": "true" }),
      collector,
      now: fixedNow,
    });

    expect(result.verdict).toBe("STALE");
    expect(result.exitCode).toBe(1);
    expect(result.evaluation?.reasons).toContainEqual(
      expect.objectContaining({
        condition: 6,
        outcome: "STALE",
        code: "SNAPSHOT_CHANGED",
      }),
    );
    expect(readFileSync(summaryFile, "utf8")).toContain("SNAPSHOT_CHANGED");
  });

  it("handles pre-snapshot collector or policy errors with a bounded ERROR report and redacts tokens", async () => {
    const longDetail = "x".repeat(2100);
    const collector: PullRequestCollector = {
      collectPullRequest: vi
        .fn()
        .mockRejectedValue(
          new Error(`GitHub API rate limit with token ghp_secret1234567890 ${longDetail}`),
        ),
    };

    const result = await runAction({
      env: baseEnv(),
      collector,
      now: fixedNow,
    });

    expect(result.verdict).toBe("ERROR");
    expect(result.exitCode).toBe(1);
    expect(result.snapshot).toBeNull();

    const outputs = parseGitHubOutputFile(readFileSync(outputFile, "utf8"));
    expect(outputs.verdict).toBe("ERROR");
    expect(outputs.summary).toContain("[REDACTED_TOKEN]");
    expect(outputs.summary).not.toContain("ghp_secret1234567890");

    const stepSummary = readFileSync(summaryFile, "utf8");
    expect(stepSummary).toContain("# Merge Verdict: ERROR");
    expect(stepSummary).toContain("[REDACTED_TOKEN]");
  });

  it("handles unreadable GITHUB_EVENT_PATH payloads cleanly before snapshot creation", async () => {
    const invalidEventFile = join(tempDir, "broken.json");
    writeFileSync(invalidEventFile, "{malformed-json", "utf8");

    const result = await runAction({
      env: baseEnv({ GITHUB_EVENT_PATH: invalidEventFile, GITHUB_REPOSITORY: "" }),
      now: fixedNow,
    });

    expect(result.verdict).toBe("ERROR");
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("Failed to read GitHub event payload");
  });

  it("records Condition 7 EXECUTION_ERROR when final snapshot re-collection fails", async () => {
    const initialFixture = createPullRequestFixture();
    const collector: PullRequestCollector = {
      collectPullRequest: vi
        .fn()
        .mockResolvedValueOnce(initialFixture)
        .mockRejectedValueOnce("Transient network reset during revalidation"),
    };

    const result = await runAction({
      env: baseEnv({ "INPUT_FAIL-FAST": "true" }),
      collector,
      now: fixedNow,
    });

    expect(result.verdict).toBe("ERROR");
    expect(result.exitCode).toBe(1);
    expect(result.snapshot).not.toBeNull();
    expect(result.evaluation?.reasons).toContainEqual(
      expect.objectContaining({
        condition: 7,
        outcome: "ERROR",
        code: "EXECUTION_ERROR",
      }),
    );
  });

  it("does not publish when a workflow_dispatch pull request number is not canonical", async () => {
    const collectPullRequest = vi.fn().mockResolvedValue(createPullRequestFixture());
    const padded = await runAction({
      env: baseEnv({
        GITHUB_EVENT_NAME: "workflow_dispatch",
        "INPUT_PULL-REQUEST-NUMBER": " 42",
      }),
      collector: { collectPullRequest },
      now: fixedNow,
    });

    expect(padded.verdict).toBe("ERROR");
    expect(padded.pullRequestNumber).toBeNull();
    expect(collectPullRequest).not.toHaveBeenCalled();

    collectPullRequest.mockClear();
    const canonical = await runAction({
      env: baseEnv({
        GITHUB_EVENT_NAME: "workflow_dispatch",
        "INPUT_PULL-REQUEST-NUMBER": "42",
      }),
      collector: { collectPullRequest },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });

    expect(canonical.pullRequestNumber).toBe(42);
    expect(collectPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ pullRequestNumber: 42 }),
    );
  });

  it("writes a job-summary-only failure when repository or pull request number is missing", async () => {
    writeFileSync(eventFile, JSON.stringify({}), "utf8");
    const collectPullRequest = vi.fn();
    const collector: PullRequestCollector = { collectPullRequest };

    const result = await runAction({
      env: baseEnv({ GITHUB_REPOSITORY: "" }),
      collector,
      now: fixedNow,
    });

    expect(result.verdict).toBe("ERROR");
    expect(result.exitCode).toBe(1);
    expect(collectPullRequest).not.toHaveBeenCalled();

    const stepSummary = readFileSync(summaryFile, "utf8");
    expect(stepSummary).toContain(
      "No GitHub check run was created because the target repository or pull request number could not be resolved.",
    );
  });

  it("enforces issue link rules when requireIssueLink is enabled", async () => {
    const fixture = createPullRequestFixture();
    const collector: PullRequestCollector = {
      collectPullRequest: vi.fn().mockResolvedValue(fixture),
    };

    const missingIssueRun = await runAction({
      env: baseEnv(),
      collector,
      now: fixedNow,
      requireIssueLink: true,
      pullRequestBody: "No ticket reference here.",
    });
    expect(missingIssueRun.verdict).toBe("FAIL");
    expect(missingIssueRun.evaluation?.reasons).toContainEqual(
      expect.objectContaining({
        condition: 8,
        outcome: "FAIL",
        code: "REPOSITORY_RULE_UNSATISFIED",
        subject: "issue-links",
      }),
    );

    const linkedIssueRun = await runAction({
      env: baseEnv(),
      collector,
      now: fixedNow,
      requireIssueLink: true,
      pullRequestBody: "Closes #13",
      codeEvidenceSatisfied: true,
    });
    expect(linkedIssueRun.verdict).toBe("PASS");
  });

  it("keeps required code evidence PENDING when semantic verification is disabled and no attestation is supplied", async () => {
    const fixture = createPullRequestFixture();
    const collector: PullRequestCollector = {
      collectPullRequest: vi.fn().mockResolvedValue(fixture),
    };

    const result = await runAction({
      env: baseEnv(),
      collector,
      now: fixedNow,
    });

    expect(result.verdict).toBe("PENDING");
    expect(result.evaluation?.reasons).toContainEqual(
      expect.objectContaining({
        condition: 8,
        outcome: "PENDING",
        code: "CODE_EVIDENCE_MISSING",
        subject: "code-evidence",
      }),
    );
  });

  it("forwards config-path inputs through collector initial, final, and pre-publish collection", async () => {
    const fixture = createPullRequestFixture();
    const collectPullRequest = vi.fn().mockResolvedValue(fixture);
    const collector: PullRequestCollector = { collectPullRequest };

    const result = await runAction({
      env: baseEnv({ "INPUT_CONFIG-PATH": ".github/custom-policy.yml" }),
      collector,
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });

    expect(result.verdict).toBe("PASS");
    expect(collectPullRequest).toHaveBeenCalledTimes(3);
    for (const call of collectPullRequest.mock.calls) {
      expect(call[0]).toEqual({
        owner: "gordonpn",
        repo: "merge-verdict",
        pullRequestNumber: 42,
        configPath: ".github/custom-policy.yml",
      });
    }
  });

  it("forwards collected ancestorCommitShas so Sourcery addressed findings resolve", async () => {
    const ancestorSha = "6d2d4577402ad953901d058425841f52d2a867fd";
    const resolvedThread = {
      id: "PRRT_sourcery_1",
      isResolved: true,
      resolvedByLogin: "sourcery-ai[bot]",
      isOutdated: true,
      path: "src/index.ts",
      line: 10,
      originalLine: 10,
      comments: [
        {
          id: "PRRC_sourcery_1",
          authorLogin: "sourcery-ai",
          body: `Medium severity finding.\n\nAddressed in [${ancestorSha}](https://github.com/gordonpn/merge-verdict/commit/${ancestorSha})`,
          bodyDigest: "digest-sourcery",
          path: "src/index.ts",
          line: 10,
          originalLine: 10,
          commitSha: ancestorSha,
          createdAt: "2026-11-14T12:00:00Z",
          updatedAt: "2026-11-14T12:00:00Z",
        },
      ],
    };
    const policyWithoutCodeEvidence = [
      "required_checks:",
      "  - ci / test",
      "verification:",
      "  require_code_evidence: false",
      "approval:",
      "  required_check: merge-verdict",
    ].join("\n");

    const withoutAncestry = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(
          createPullRequestFixture({
            ancestorCommitShas: [],
            policyContent: policyWithoutCodeEvidence,
            reviewThreads: [resolvedThread],
          }),
        ),
      },
      now: fixedNow,
    });
    expect(withoutAncestry.verdict).toBe("FAIL");
    expect(withoutAncestry.snapshot?.reviewers["sourcery-ai"]?.findings[0]?.isResolved).toBe(false);

    const withAncestry = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(
          createPullRequestFixture({
            ancestorCommitShas: [ancestorSha],
            policyContent: policyWithoutCodeEvidence,
            reviewThreads: [resolvedThread],
          }),
        ),
      },
      now: fixedNow,
    });

    expect(withAncestry.verdict).toBe("PASS");
    expect(withAncestry.snapshot?.reviewers["sourcery-ai"]?.findings[0]?.isResolved).toBe(true);
  });

  it("enforces protected verification.require_issue_links against collected PR body", async () => {
    const policyWithIssueLinks = [
      "required_checks:",
      "  - ci / test",
      "verification:",
      "  require_code_evidence: false",
      "  require_issue_links: true",
    ].join("\n");

    const missingBodyRun = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi
          .fn()
          .mockResolvedValue(
            createPullRequestFixture({ body: null, policyContent: policyWithIssueLinks }),
          ),
      },
      now: fixedNow,
    });
    expect(missingBodyRun.verdict).toBe("FAIL");
    expect(missingBodyRun.evaluation?.reasons).toContainEqual(
      expect.objectContaining({
        condition: 8,
        outcome: "FAIL",
        code: "REPOSITORY_RULE_UNSATISFIED",
        subject: "issue-links",
      }),
    );

    const linkedBodyRun = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi
          .fn()
          .mockResolvedValue(
            createPullRequestFixture({ body: "Refs #72", policyContent: policyWithIssueLinks }),
          ),
      },
      now: fixedNow,
    });
    expect(linkedBodyRun.verdict).toBe("PASS");

    const overriddenRun = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi
          .fn()
          .mockResolvedValue(
            createPullRequestFixture({ body: null, policyContent: policyWithIssueLinks }),
          ),
      },
      now: fixedNow,
      requireIssueLink: false,
    });
    expect(overriddenRun.verdict).toBe("PASS");
  });

  it("returns STALE when base policy or changed files mutate between initial and final collection", async () => {
    const initialFixture = createPullRequestFixture();
    const mutatedPolicyFixture = createPullRequestFixture({
      policyVersion: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    const policyCollector: PullRequestCollector = {
      collectPullRequest: vi
        .fn()
        .mockResolvedValueOnce(initialFixture)
        .mockResolvedValueOnce(mutatedPolicyFixture),
    };

    const stalePolicyRun = await runAction({
      env: baseEnv(),
      collector: policyCollector,
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(stalePolicyRun.verdict).toBe("STALE");
    expect(stalePolicyRun.evaluation?.reasons).toContainEqual(
      expect.objectContaining({
        condition: 6,
        outcome: "STALE",
        code: "SNAPSHOT_CHANGED",
      }),
    );

    const mutatedPathsFixture = createPullRequestFixture({
      changedFilePaths: ["docs/guide.md", "src/critical.ts"],
    });
    const pathsCollector: PullRequestCollector = {
      collectPullRequest: vi
        .fn()
        .mockResolvedValueOnce(initialFixture)
        .mockResolvedValueOnce(mutatedPathsFixture),
    };

    const stalePathsRun = await runAction({
      env: baseEnv(),
      collector: pathsCollector,
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(stalePathsRun.verdict).toBe("STALE");
  });

  it("returns STALE when PR body changes during final or pre-publish checks under require_issue_links", async () => {
    const policyWithIssueLinks = [
      "required_checks:",
      "  - ci / test",
      "verification:",
      "  require_code_evidence: false",
      "  require_issue_links: true",
    ].join("\n");
    const linkedFixture = createPullRequestFixture({
      body: "Refs #72",
      policyContent: policyWithIssueLinks,
    });
    const unlinkedFixture = createPullRequestFixture({
      body: "Issue link removed",
      policyContent: policyWithIssueLinks,
    });

    const finalDriftRun = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi
          .fn()
          .mockResolvedValueOnce(linkedFixture)
          .mockResolvedValueOnce(unlinkedFixture),
      },
      now: fixedNow,
    });
    expect(finalDriftRun.verdict).toBe("STALE");
    expect(finalDriftRun.evaluation?.reasons).toContainEqual(
      expect.objectContaining({
        condition: 6,
        outcome: "STALE",
        code: "SNAPSHOT_CHANGED",
      }),
    );

    const checks = createChecksFixture();
    const prePublishDriftRun = await runAction({
      env: baseEnv(),
      checksClient: checks.client,
      collector: {
        collectPullRequest: vi
          .fn()
          .mockResolvedValueOnce(linkedFixture)
          .mockResolvedValueOnce(linkedFixture)
          .mockResolvedValueOnce(unlinkedFixture),
      },
      now: fixedNow,
    });
    expect(prePublishDriftRun.verdict).toBe("STALE");
    expect(checks.createCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "completed",
        conclusion: "action_required",
      }),
    );
  });

  it("excludes owned check artifacts from snapshot checkRuns and fingerprint without masking external check drift", async () => {
    const fixture = createPullRequestFixture();
    const ownedCheck = (
      name: string,
      conclusion: string | null,
      appSlug: string | null = null,
    ) => ({
      id: 90,
      name,
      status: conclusion === null ? ("in_progress" as const) : ("completed" as const),
      conclusion,
      commitSha: fixture.headSha,
      detailsUrl: null,
      appSlug,
      output: { title: name, summary: null, text: null },
      startedAt: "2026-11-14T12:00:00Z",
      completedAt: conclusion === null ? null : "2026-11-14T12:01:00Z",
    });

    const initialWithOwned = createPullRequestFixture({
      policyContent: [
        "required_checks:",
        "  - ci / test",
        "approval:",
        '  required_check: "Merge Verdict / policy"',
      ].join("\n"),
      checkRuns: [
        ...fixture.checkRuns,
        ownedCheck("merge-verdict", "success", "merge-verdict"),
        ownedCheck("Merge Verdict / policy", null, "merge-verdict"),
        ownedCheck("runner / merge-verdict", "failure", "github-actions"),
      ],
    });
    const changedOwnedOnly = createPullRequestFixture({
      policyContent: initialWithOwned.policyContent,
      checkRuns: [
        ...fixture.checkRuns,
        ownedCheck("merge-verdict", "failure", "merge-verdict"),
        ownedCheck("Merge Verdict / policy", "success", "merge-verdict"),
        ownedCheck("runner / merge-verdict", "success", "github-actions"),
      ],
    });

    const ownedOnlyResult = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi
          .fn()
          .mockResolvedValueOnce(initialWithOwned)
          .mockResolvedValueOnce(changedOwnedOnly)
          .mockResolvedValueOnce(changedOwnedOnly),
      },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(ownedOnlyResult.verdict).toBe("PASS");
    expect(Object.keys(ownedOnlyResult.snapshot?.checkRuns ?? {})).toEqual(["ci / test"]);

    const mutatedExternal = createPullRequestFixture({
      policyContent: initialWithOwned.policyContent,
      checkRuns: [
        {
          id: 10,
          name: "ci / test",
          status: "completed",
          conclusion: "failure",
          commitSha: fixture.headSha,
          detailsUrl: null,
          output: { title: "ci / test", summary: "Failed", text: null },
          startedAt: "2026-11-14T12:00:00Z",
          completedAt: "2026-11-14T12:01:00Z",
        },
        ...initialWithOwned.checkRuns.slice(1),
      ],
    });
    const externalDriftResult = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi
          .fn()
          .mockResolvedValueOnce(initialWithOwned)
          .mockResolvedValueOnce(mutatedExternal),
      },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(externalDriftResult.verdict).toBe("STALE");

    const selfDependencyFixture = createPullRequestFixture({
      policyContent: [
        "required_checks:",
        "  - merge-verdict",
        "approval:",
        "  required_check: merge-verdict",
      ].join("\n"),
      checkRuns: [...fixture.checkRuns, ownedCheck("merge-verdict", "success", "merge-verdict")],
    });
    const selfDependencyResult = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(selfDependencyFixture),
      },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(selfDependencyResult.verdict).toBe("PENDING");
    expect(selfDependencyResult.evaluation?.reasons).toContainEqual(
      expect.objectContaining({
        condition: 1,
        outcome: "PENDING",
        subject: "merge-verdict",
      }),
    );

    const thirdPartyInitial = createPullRequestFixture({
      policyContent: initialWithOwned.policyContent,
      checkRuns: [
        ...fixture.checkRuns,
        ownedCheck("merge-verdict", "success", "third-party-ci"),
        ownedCheck("Merge Verdict / policy", "success", "third-party-ci"),
        ownedCheck("runner / merge-verdict", "success", "third-party-ci"),
      ],
    });
    const thirdPartyIncludedResult = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(thirdPartyInitial),
      },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(thirdPartyIncludedResult.verdict).toBe("PASS");
    expect(Object.keys(thirdPartyIncludedResult.snapshot?.checkRuns ?? {})).toEqual(
      expect.arrayContaining([
        "ci / test",
        "merge-verdict",
        "Merge Verdict / policy",
        "runner / merge-verdict",
      ]),
    );

    const thirdPartyDrifted = createPullRequestFixture({
      policyContent: initialWithOwned.policyContent,
      checkRuns: [
        ...fixture.checkRuns,
        ownedCheck("merge-verdict", "failure", "third-party-ci"),
        ownedCheck("Merge Verdict / policy", "success", "third-party-ci"),
        ownedCheck("runner / merge-verdict", "success", "third-party-ci"),
      ],
    });
    const thirdPartyDriftResult = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi
          .fn()
          .mockResolvedValueOnce(thirdPartyInitial)
          .mockResolvedValueOnce(thirdPartyDrifted),
      },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(thirdPartyDriftResult.verdict).toBe("STALE");

    const thirdPartyRequiredFailFixture = createPullRequestFixture({
      policyContent: [
        "required_checks:",
        "  - Merge Verdict / policy",
        "approval:",
        "  required_check: Merge Verdict / policy",
      ].join("\n"),
      checkRuns: [
        ...fixture.checkRuns,
        ownedCheck("Merge Verdict / policy", "failure", "third-party-ci"),
      ],
    });
    const thirdPartyRequiredFailResult = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(thirdPartyRequiredFailFixture),
      },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(thirdPartyRequiredFailResult.verdict).toBe("FAIL");

    const githubActionsOwnedFixture = createPullRequestFixture({
      policyContent: initialWithOwned.policyContent,
      checkRuns: [
        ...fixture.checkRuns,
        ownedCheck("merge-verdict", "failure", "github-actions"),
        ownedCheck("Merge Verdict / policy", null, "github-actions"),
      ],
    });
    const githubActionsOwnedResult = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(githubActionsOwnedFixture),
      },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(githubActionsOwnedResult.verdict).toBe("PASS");
    expect(Object.keys(githubActionsOwnedResult.snapshot?.checkRuns ?? {})).toEqual(["ci / test"]);

    const unattributedInitial = createPullRequestFixture({
      policyContent: initialWithOwned.policyContent,
      checkRuns: [
        ...fixture.checkRuns,
        ownedCheck("merge-verdict", "success", null),
        ownedCheck("Merge Verdict / policy", "success", null),
        ownedCheck("runner / merge-verdict", "success", null),
      ],
    });
    const unattributedIncludedResult = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(unattributedInitial),
      },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(unattributedIncludedResult.verdict).toBe("PASS");
    expect(Object.keys(unattributedIncludedResult.snapshot?.checkRuns ?? {})).toEqual(
      expect.arrayContaining([
        "ci / test",
        "merge-verdict",
        "Merge Verdict / policy",
        "runner / merge-verdict",
      ]),
    );

    const unattributedRequiredFailFixture = createPullRequestFixture({
      policyContent: [
        "required_checks:",
        "  - Merge Verdict / policy",
        "approval:",
        "  required_check: Merge Verdict / policy",
      ].join("\n"),
      checkRuns: [...fixture.checkRuns, ownedCheck("Merge Verdict / policy", "failure", null)],
    });
    const unattributedRequiredFailResult = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(unattributedRequiredFailFixture),
      },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(unattributedRequiredFailResult.verdict).toBe("FAIL");
  });

  it("applies authorized head-SHA maintainer waivers end to end and rejects stale or unprivileged waivers", async () => {
    const prFixture = createPullRequestFixture();
    const policyWithDeepSeek = [
      "required_checks:",
      "  - ci / test",
      "required_reviewers:",
      "  - deepseek-review",
      "approval:",
      "  required_check: merge-verdict",
    ].join("\n");
    const blockingReview = {
      id: 201,
      reviewerLogin: "github-actions[bot]",
      state: "COMMENTED" as const,
      commitSha: prFixture.headSha,
      submittedAt: "2026-12-01T12:00:00Z",
      body: [
        "## Verdict: REQUEST CHANGES",
        "",
        "## Material Findings",
        "",
        "### 1. HIGH: False positive finding",
        "Details.",
      ].join("\n"),
      bodyDigest: "deepseek-fp",
    };

    const authorizedFixture = createPullRequestFixture({
      policyContent: policyWithDeepSeek,
      reviews: [blockingReview],
      conversationComments: [
        {
          id: 999,
          authorLogin: "gordonpn",
          authorType: "User",
          authorAssociation: "OWNER",
          authorPermission: "admin",
          body: `/merge-verdict waive reviewer deepseek-review sha ${prFixture.headSha} --reason False positive verified in review`,
          bodyDigest: "waiver-digest",
          createdAt: "2026-12-01T12:05:00Z",
          updatedAt: null,
        },
      ],
    });
    const checks = createChecksFixture();
    const passRun = await runAction({
      env: baseEnv(),
      checksClient: checks.client,
      collector: { collectPullRequest: vi.fn().mockResolvedValue(authorizedFixture) },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(passRun.verdict).toBe("PASS");
    expect(passRun.report).toContain("## Applied waivers");
    expect(passRun.report).toContain("False positive verified in review");
    expect(checks.createCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({
        conclusion: "success",
        output: expect.objectContaining({
          summary: expect.stringContaining("1 applied waivers"),
        }),
      }),
    );

    const unauthorizedFixture = createPullRequestFixture({
      policyContent: policyWithDeepSeek,
      reviews: [blockingReview],
      conversationComments: [
        {
          id: 1000,
          authorLogin: "contributor",
          authorType: "User",
          authorAssociation: "CONTRIBUTOR",
          authorPermission: "admin",
          body: `/merge-verdict waive reviewer deepseek-review sha ${prFixture.headSha} --reason Unauthorized waiver`,
          bodyDigest: "unauth-digest",
          createdAt: "2026-12-01T12:05:00Z",
          updatedAt: null,
        },
      ],
    });
    const failUnauthorized = await runAction({
      env: baseEnv(),
      collector: { collectPullRequest: vi.fn().mockResolvedValue(unauthorizedFixture) },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(failUnauthorized.verdict).toBe("FAIL");

    const staleShaFixture = createPullRequestFixture({
      policyContent: policyWithDeepSeek,
      reviews: [blockingReview],
      conversationComments: [
        {
          id: 1001,
          authorLogin: "gordonpn",
          authorType: "User",
          authorAssociation: "OWNER",
          authorPermission: "admin",
          body: `/merge-verdict waive reviewer deepseek-review sha ${"f".repeat(40)} --reason Older commit waiver`,
          bodyDigest: "stale-digest",
          createdAt: "2026-12-01T12:05:00Z",
          updatedAt: null,
        },
      ],
    });
    const failStaleSha = await runAction({
      env: baseEnv(),
      collector: { collectPullRequest: vi.fn().mockResolvedValue(staleShaFixture) },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(failStaleSha.verdict).toBe("FAIL");

    const downgradedWaiverFixture = createPullRequestFixture({
      policyContent: policyWithDeepSeek,
      reviews: [blockingReview],
      conversationComments: [
        {
          id: 999,
          authorLogin: "gordonpn",
          authorType: "User",
          authorAssociation: "CONTRIBUTOR",
          authorPermission: "admin",
          body: `/merge-verdict waive reviewer deepseek-review sha ${prFixture.headSha} --reason False positive verified in review`,
          bodyDigest: "waiver-digest",
          createdAt: "2026-12-01T12:05:00Z",
          updatedAt: null,
        },
      ],
    });
    const staleMidRun = await runAction({
      env: baseEnv(),
      checksClient: createChecksFixture().client,
      collector: {
        collectPullRequest: vi
          .fn()
          .mockResolvedValueOnce(authorizedFixture)
          .mockResolvedValueOnce(downgradedWaiverFixture)
          .mockResolvedValue(downgradedWaiverFixture),
      },
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(staleMidRun.verdict).toBe("STALE");
  });

  it("uses INPUT_ALLOWED-WORKFLOWS to admit or skip workflow_run events in runAction", async () => {
    const workflowRunEventPath = join(tempDir, "workflow_run_event.json");
    writeFileSync(
      workflowRunEventPath,
      JSON.stringify({
        repository: { full_name: "gordonpn/merge-verdict" },
        workflow_run: {
          name: "CI",
          head_repository: { full_name: "gordonpn/merge-verdict" },
          pull_requests: [{ number: 42 }],
        },
      }),
      "utf8",
    );

    const fixture = createPullRequestFixture();
    const collectPullRequest = vi.fn().mockResolvedValue(fixture);
    const allowedResult = await runAction({
      env: baseEnv({
        GITHUB_EVENT_NAME: "workflow_run",
        GITHUB_EVENT_PATH: workflowRunEventPath,
        "INPUT_ALLOWED-WORKFLOWS": "CI, Release Checks",
      }),
      collector: { collectPullRequest },
      checksClient: createChecksFixture().client,
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });

    expect(allowedResult.skipped).toBe(false);
    expect(allowedResult.verdict).toBe("PASS");
    expect(collectPullRequest).toHaveBeenCalledTimes(3);

    const skippedCollect = vi.fn();
    const skippedResult = await runAction({
      env: baseEnv({
        GITHUB_EVENT_NAME: "workflow_run",
        GITHUB_EVENT_PATH: workflowRunEventPath,
        "INPUT_ALLOWED-WORKFLOWS": "Other Workflow",
      }),
      collector: { collectPullRequest: skippedCollect },
      now: fixedNow,
    });

    expect(skippedResult.skipped).toBe(true);
    expect(skippedResult.verdict).toBe("SKIPPED_SELF_EVENT");
    expect(skippedCollect).not.toHaveBeenCalled();

    for (const selfName of ["PR Gate", "merge-verdict"]) {
      const selfEventPath = join(tempDir, `workflow_run_${selfName.replace(/\W+/g, "_")}.json`);
      writeFileSync(
        selfEventPath,
        JSON.stringify({
          repository: { full_name: "gordonpn/merge-verdict" },
          workflow_run: {
            name: selfName,
            head_repository: { full_name: "gordonpn/merge-verdict" },
            pull_requests: [{ number: 42 }],
          },
        }),
        "utf8",
      );
      const selfCollect = vi.fn();
      const selfResult = await runAction({
        env: baseEnv({
          GITHUB_EVENT_NAME: "workflow_run",
          GITHUB_EVENT_PATH: selfEventPath,
          GITHUB_WORKFLOW: "PR Gate",
          "INPUT_ALLOWED-WORKFLOWS": "CI, PR Gate, merge-verdict",
        }),
        collector: { collectPullRequest: selfCollect },
        now: fixedNow,
      });
      expect(selfResult.skipped).toBe(true);
      expect(selfResult.verdict).toBe("SKIPPED_SELF_EVENT");
      expect(selfResult.skipReason).toContain("self workflow");
      expect(selfCollect).not.toHaveBeenCalled();
    }
  });

  it("wires ApprovalProvider, risk eligibility, token isolation, dismissal, and failure isolation", async () => {
    const headSha = createPullRequestFixture().headSha;
    const ownedApproval: ApprovalReview = {
      id: 700,
      author: "merge-verdict[bot]",
      commitId: headSha,
      state: "APPROVED",
      submittedAt: "2026-12-01T12:00:00Z",
    };

    const makeApprovalClientMock = (overrides: Partial<ApprovalClient> = {}): ApprovalClient => ({
      getHeadSha: vi.fn(async () => headSha),
      listReviews: vi.fn(async () => []),
      submitApproval: vi.fn<ApprovalClient["submitApproval"]>(async (target) => ({
        id: 701,
        author: "merge-verdict[bot]",
        commitId: target.commitId,
        state: "APPROVED",
        submittedAt: "2026-12-01T12:01:00Z",
      })),
      dismissReview: vi.fn(async () => {}),
      isOwnedReview: vi.fn((review) => review.author === "merge-verdict[bot]"),
      ...overrides,
    });

    // 1. provider=none performs zero approval client calls
    const unusedFactory = vi.fn();
    const noneResult = await runAction({
      env: baseEnv(),
      collector: { collectPullRequest: vi.fn().mockResolvedValue(createPullRequestFixture()) },
      checksClient: createChecksFixture().client,
      createApprovalClient: unusedFactory,
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(noneResult.verdict).toBe("PASS");
    expect(noneResult.approvalResult?.approvalStatus).toBe("skipped_provider_none");
    expect(unusedFactory).not.toHaveBeenCalled();
    expect(readFileSync(outputFile, "utf8")).toContain("approval-status<<");
    expect(readFileSync(outputFile, "utf8")).toContain("skipped_provider_none");

    // 2. github_app + eligible PASS submits approval and forwards checkRunUrl
    const appPolicy = [
      "required_checks:",
      "  - ci / test",
      "verification:",
      "  require_code_evidence: false",
      "approval:",
      "  required_check: merge-verdict",
      "  providers:",
      "    - github_app",
      "  risk:",
      "    low:",
      "      paths:",
      '        - "docs/**"',
      "      automated_approval: allowed",
      "      require_human_review: false",
      "      effort: lite",
      "    high:",
      "      paths:",
      '        - "src/**"',
      "      automated_approval: disallowed",
      "      require_human_review: true",
      "      effort: max",
    ].join("\n");

    const submitClient = makeApprovalClientMock();
    const submittedFactory = vi.fn(() => submitClient);
    const submitRes = await runAction({
      env: baseEnv({ "INPUT_APPROVAL-TOKEN": "ghs_app_installation_token" }),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(
          createPullRequestFixture({
            changedFilePaths: ["docs/guide.md"],
            policyContent: appPolicy,
          }),
        ),
      },
      checksClient: createChecksFixture().client,
      createApprovalClient: submittedFactory,
      now: fixedNow,
    });
    expect(submitRes.verdict).toBe("PASS");
    expect(submittedFactory).toHaveBeenCalledWith("ghs_app_installation_token", {
      hasDedicatedToken: true,
    });
    expect(submitRes.approvalResult).toMatchObject({
      approvalStatus: "submitted",
      provider: "github_app",
      reviewId: 701,
    });
    expect(submitClient.submitApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        commitId: headSha,
        body: expect.stringContaining("https://example.test/check"),
      }),
    );
    expect(submitRes.report).toContain("Approval status: `submitted`");

    // 3. Ineligible risk tier skips approval and dismisses prior owned approval
    const ineligibleClient = makeApprovalClientMock({
      listReviews: vi.fn(async () => [ownedApproval]),
    });
    const fallbackFactory = vi.fn(() => ineligibleClient);
    const ineligibleRes = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(
          createPullRequestFixture({
            changedFilePaths: ["src/core.ts"],
            policyContent: appPolicy,
          }),
        ),
      },
      checksClient: createChecksFixture().client,
      createApprovalClient: fallbackFactory,
      now: fixedNow,
    });
    expect(ineligibleRes.verdict).toBe("PASS");
    expect(fallbackFactory).toHaveBeenCalledWith("test-token", { hasDedicatedToken: false });
    expect(ineligibleRes.approvalResult?.approvalStatus).toBe("skipped_by_policy");
    expect(ineligibleClient.dismissReview).toHaveBeenCalledWith({
      owner: "gordonpn",
      repo: "merge-verdict",
      pullNumber: 42,
      reviewId: 700,
    });
    expect(ineligibleClient.submitApproval).not.toHaveBeenCalled();

    // 4. Non-PASS verdict dismisses prior owned approval while keeping FAIL verdict
    const failClient = makeApprovalClientMock({
      listReviews: vi.fn(async () => [ownedApproval]),
    });
    const failRes = await runAction({
      env: baseEnv({ "INPUT_FAIL-FAST": "true", "INPUT_APPROVAL-TOKEN": "ghs_app_token" }),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(
          createPullRequestFixture({
            changedFilePaths: ["docs/guide.md"],
            policyContent: appPolicy,
            checkRuns: [
              {
                id: 101,
                name: "ci / test",
                status: "completed",
                conclusion: "failure",
                commitSha: headSha,
                detailsUrl: "https://example.test/fail",
                output: {
                  title: "Failed",
                  summary: "Tests failed",
                  text: null,
                },
                startedAt: "2026-11-14T12:00:00Z",
                completedAt: "2026-11-14T12:01:00Z",
              },
            ],
          }),
        ),
      },
      checksClient: createChecksFixture().client,
      approvalClient: failClient,
      now: fixedNow,
    });
    expect(failRes.verdict).toBe("FAIL");
    expect(failRes.exitCode).toBe(1);
    expect(failRes.approvalResult?.approvalStatus).toBe("skipped_by_policy");
    expect(failClient.dismissReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: 700 }),
    );
    expect(failClient.submitApproval).not.toHaveBeenCalled();

    // 5. github_copilot forwards resolved effort mapped from risk tier
    const copilotPolicy = appPolicy.replace("github_app", "github_copilot");
    const requestCopilotReview = vi.fn(async () => {});
    const copilotClient = makeApprovalClientMock({ requestCopilotReview });
    const copilotRes = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(
          createPullRequestFixture({
            changedFilePaths: ["docs/guide.md"],
            policyContent: copilotPolicy,
          }),
        ),
      },
      checksClient: createChecksFixture().client,
      approvalClient: copilotClient,
      now: fixedNow,
    });
    expect(copilotRes.verdict).toBe("PASS");
    expect(copilotRes.approvalResult?.approvalStatus).toBe("requested_pending");
    expect(requestCopilotReview).toHaveBeenCalledWith(
      expect.objectContaining({ headSha, effort: "Lite" }),
    );

    // 6. Approval client exception is isolated and tokens are sanitized
    const throwingClient = makeApprovalClientMock({
      submitApproval: vi.fn(async () => {
        throw new Error("HTTP 500 with ghp_secretTokenValue12345");
      }),
    });
    const errorRes = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(
          createPullRequestFixture({
            changedFilePaths: ["docs/guide.md"],
            policyContent: appPolicy,
          }),
        ),
      },
      checksClient: createChecksFixture().client,
      approvalClient: throwingClient,
      now: fixedNow,
    });
    expect(errorRes.verdict).toBe("PASS");
    expect(errorRes.exitCode).toBe(0);
    expect(errorRes.approvalResult?.approvalStatus).toBe("failed");
    expect(errorRes.report).toContain("[REDACTED_TOKEN]");
    expect(errorRes.report).not.toContain("ghp_secretTokenValue12345");

    // 7. Multi-provider fallback advances from failed github_copilot to github_app
    const fallbackPolicy = [
      "required_checks:",
      "  - ci / test",
      "verification:",
      "  require_code_evidence: false",
      "approval:",
      "  required_check: merge-verdict",
      "  providers:",
      "    - github_copilot",
      "    - github_app",
      "  risk:",
      "    low:",
      "      paths:",
      '        - "docs/**"',
      "      automated_approval: allowed",
      "      require_human_review: false",
      "      effort: balanced",
    ].join("\n");
    const multiClient = makeApprovalClientMock();
    const multiRes = await runAction({
      env: baseEnv({ "INPUT_APPROVAL-TOKEN": "ghs_app_token" }),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(
          createPullRequestFixture({
            changedFilePaths: ["docs/guide.md"],
            policyContent: fallbackPolicy,
          }),
        ),
      },
      checksClient: createChecksFixture().client,
      approvalClient: multiClient,
      now: fixedNow,
    });
    expect(multiRes.verdict).toBe("PASS");
    expect(multiRes.approvalResult).toMatchObject({
      approvalStatus: "submitted",
      provider: "github_app",
      reviewId: 701,
    });
    expect(multiClient.listReviews).toHaveBeenCalledTimes(2);
    expect(multiClient.submitApproval).toHaveBeenCalledTimes(1);

    // 8. Default Octokit client attests ownership via merge-verdict[bot] + body prefix even when falling back to github-token
    const createReviewPayload = [
      {
        id: 700,
        user: { login: "merge-verdict[bot]" },
        commit_id: headSha,
        state: "APPROVED",
        submitted_at: "2026-12-01T12:00:00Z",
        body: `${MERGE_VERDICT_APPROVAL_BODY_PREFIX}${headSha}`,
      },
      {
        id: 705,
        user: { login: "merge-verdict[bot]" },
        commit_id: headSha,
        state: "APPROVED",
        submitted_at: "2026-12-01T12:00:00Z",
        body: "Unrelated bot review comment",
      },
      {
        id: 706,
        user: { login: "github-actions[bot]" },
        commit_id: headSha,
        state: "APPROVED",
        submitted_at: "2026-12-01T12:00:00Z",
        body: `${MERGE_VERDICT_APPROVAL_BODY_PREFIX}${headSha}`,
      },
    ];
    for (const hasDedicated of [true, false]) {
      const attestedOctokit = new Octokit({
        auth: hasDedicated ? "ghs_app_token" : "ghp_fallback",
      });
      attestedOctokit.hook.wrap("request", async (_request, options) => {
        expect(options.url).toContain("/reviews");
        return {
          status: 200,
          url: "https://api.github.com/repos/gordonpn/merge-verdict/pulls/42/reviews",
          headers: {},
          data: createReviewPayload,
        } as never;
      });
      const attestedClient = createDefaultOctokitApprovalClient(attestedOctokit, hasDedicated);
      const listedReviews = await attestedClient.listReviews({
        owner: "gordonpn",
        repo: "merge-verdict",
        pullNumber: 42,
      });
      expect(attestedClient.isOwnedReview(listedReviews[0] as ApprovalReview)).toBe(true);
      expect(attestedClient.isOwnedReview(listedReviews[1] as ApprovalReview)).toBe(false);
      expect(attestedClient.isOwnedReview(listedReviews[2] as ApprovalReview)).toBe(false);
    }

    // 9. github_app without dedicated approval-token invokes github-token fallback via createApprovalClient
    const fallbackTokenFactory = vi.fn(() => makeApprovalClientMock());
    const fallbackAppRes = await runAction({
      env: baseEnv(),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(
          createPullRequestFixture({
            changedFilePaths: ["docs/guide.md"],
            policyContent: appPolicy,
          }),
        ),
      },
      checksClient: createChecksFixture().client,
      createApprovalClient: fallbackTokenFactory,
      now: fixedNow,
    });
    expect(fallbackAppRes.verdict).toBe("PASS");
    expect(fallbackTokenFactory).toHaveBeenCalledWith("test-token", { hasDedicatedToken: false });
    expect(fallbackAppRes.approvalResult?.approvalStatus).toBe("submitted");

    // 10. Returned failed status populates approvalDiagnostic
    const returnedFailedClient = makeApprovalClientMock({
      submitApproval: vi.fn<ApprovalClient["submitApproval"]>(async (target) => ({
        id: 702,
        author: "github-actions[bot]",
        commitId: target.commitId,
        state: "APPROVED",
        submittedAt: "2026-12-01T12:02:00Z",
      })),
    });
    const returnedFailedRes = await runAction({
      env: baseEnv({ "INPUT_APPROVAL-TOKEN": "ghs_app_token" }),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(
          createPullRequestFixture({
            changedFilePaths: ["docs/guide.md"],
            policyContent: appPolicy,
          }),
        ),
      },
      checksClient: createChecksFixture().client,
      approvalClient: returnedFailedClient,
      now: fixedNow,
    });
    expect(returnedFailedRes.approvalResult?.approvalStatus).toBe("failed");
    expect(returnedFailedRes.report).toContain("Provider returned failed approval status");

    // 11. Stale head SHA during non-PASS cleanup preserves newer head approvals
    const staleCleanupClient = makeApprovalClientMock({
      getHeadSha: vi.fn(async () => "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"),
      listReviews: vi.fn(async () => [ownedApproval]),
    });
    const staleCleanupRes = await runAction({
      env: baseEnv({ "INPUT_APPROVAL-TOKEN": "ghs_app_token" }),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(
          createPullRequestFixture({
            changedFilePaths: ["src/core.ts"],
            policyContent: appPolicy,
          }),
        ),
      },
      checksClient: createChecksFixture().client,
      approvalClient: staleCleanupClient,
      now: fixedNow,
    });
    expect(staleCleanupRes.approvalResult?.approvalStatus).toBe("failed");
    expect(staleCleanupClient.dismissReview).not.toHaveBeenCalled();

    // 12. Policy switch to none with approval-token dismisses prior owned approval
    const nonePolicyCleanupClient = makeApprovalClientMock({
      listReviews: vi.fn(async () => [ownedApproval]),
    });
    const nonePolicyCleanupRes = await runAction({
      env: baseEnv({ "INPUT_APPROVAL-TOKEN": "ghs_app_token" }),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(
          createPullRequestFixture({
            changedFilePaths: ["src/core.ts"],
          }),
        ),
      },
      checksClient: createChecksFixture().client,
      createApprovalClient: () => nonePolicyCleanupClient,
      now: fixedNow,
      codeEvidenceSatisfied: true,
    });
    expect(nonePolicyCleanupRes.verdict).toBe("PASS");
    expect(nonePolicyCleanupRes.approvalResult?.approvalStatus).toBe("skipped_by_policy");
    expect(nonePolicyCleanupClient.dismissReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: 700 }),
    );

    // 13. Check publication failure dismisses prior owned approval before returning ERROR
    const pubErrCleanupClient = makeApprovalClientMock({
      listReviews: vi.fn(async () => [ownedApproval]),
    });
    const failingChecksClient: ChecksClient = {
      ...createChecksFixture().client,
      createCheckRun: vi.fn(async () => {
        throw new Error("Checks API 500");
      }),
    };
    const pubErrRes = await runAction({
      env: baseEnv({ "INPUT_APPROVAL-TOKEN": "ghs_app_token" }),
      collector: {
        collectPullRequest: vi.fn().mockResolvedValue(
          createPullRequestFixture({
            changedFilePaths: ["docs/guide.md"],
            policyContent: appPolicy,
          }),
        ),
      },
      checksClient: failingChecksClient,
      approvalClient: pubErrCleanupClient,
      now: fixedNow,
    });
    expect(pubErrRes.verdict).toBe("ERROR");
    expect(pubErrCleanupClient.dismissReview).toHaveBeenCalledWith(
      expect.objectContaining({ reviewId: 700 }),
    );
    expect(readFileSync(outputFile, "utf8")).toContain("not_run");
  });
});
