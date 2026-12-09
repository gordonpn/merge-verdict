import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  ALLOWED_REVIEWER_BOTS,
  ALLOWED_WORKFLOW_RUN_NAMES,
  extractPullRequestNumber,
} from "../../src/action/index.js";

const workflowDirectory = fileURLToPath(new URL("../../.github/workflows/", import.meta.url));
const policyPath = fileURLToPath(new URL("../../.github/merge-verdict.yml", import.meta.url));

interface WorkflowDefinition {
  name?: string;
  on?: {
    workflow_run?: {
      workflows?: string[];
    };
  };
  jobs?: Record<string, { name?: string }>;
}

interface PolicyDefinition {
  required_checks?: string[];
}

describe("automatic verdict workflow routing", () => {
  it("keeps configured producer names aligned with declared or registered workflow identities", () => {
    const workflow = parse(
      readFileSync(`${workflowDirectory}/merge-verdict.yml`, "utf8"),
    ) as WorkflowDefinition;
    const policy = parse(readFileSync(policyPath, "utf8")) as PolicyDefinition;

    const producerWorkflows = readdirSync(workflowDirectory)
      .filter((file) => file.endsWith(".yml") && file !== "merge-verdict.yml")
      .map(
        (file) => parse(readFileSync(`${workflowDirectory}/${file}`, "utf8")) as WorkflowDefinition,
      );

    const producerNames = producerWorkflows
      .map((entry) => entry.name)
      .filter((name): name is string => typeof name === "string" && name.length > 0);

    const jobNameToWorkflowName = new Map<string, string>();
    for (const producer of producerWorkflows) {
      if (!producer.name) {
        continue;
      }
      jobNameToWorkflowName.set(producer.name, producer.name);
      if (producer.jobs) {
        for (const job of Object.values(producer.jobs)) {
          if (job.name) {
            jobNameToWorkflowName.set(job.name, producer.name);
          }
        }
      }
    }

    const configuredWorkflows = workflow.on?.workflow_run?.workflows ?? [];
    expect(configuredWorkflows.length).toBeGreaterThan(0);
    for (const name of configuredWorkflows) {
      // Default setup is registered as CodeQL; this does not prove dynamic completion delivery.
      // The inactive advanced YAML is named CodeQL.
      expect([...producerNames, "CodeQL"]).toContain(name);
    }
    expect(configuredWorkflows).not.toContain(workflow.name);

    for (const requiredCheck of policy.required_checks ?? []) {
      const owningWorkflow = jobNameToWorkflowName.get(requiredCheck);
      expect(owningWorkflow).toBeDefined();
      if (owningWorkflow) {
        expect(configuredWorkflows).toContain(owningWorkflow);
        expect(ALLOWED_WORKFLOW_RUN_NAMES.has(owningWorkflow)).toBe(true);
      }
    }
  });

  it("keeps ALLOWED_WORKFLOW_RUN_NAMES in sync with on.workflow_run.workflows", () => {
    const rawWorkflow = readFileSync(`${workflowDirectory}/merge-verdict.yml`, "utf8");
    const workflow = parse(rawWorkflow) as WorkflowDefinition;
    const declaredWorkflows = workflow.on?.workflow_run?.workflows ?? [];
    expect(new Set(declaredWorkflows)).toEqual(ALLOWED_WORKFLOW_RUN_NAMES);
  });

  it("pins actions/checkout to the default branch for trusted evaluation", () => {
    const raw = readFileSync(`${workflowDirectory}/merge-verdict.yml`, "utf8");
    const workflow = parse(raw) as {
      jobs?: {
        evaluate?: {
          steps?: Array<{
            name?: string;
            uses?: string;
            with?: { ref?: string };
          }>;
        };
      };
    };

    const checkoutSteps = (workflow.jobs?.evaluate?.steps ?? []).filter((step) =>
      step.uses?.startsWith("actions/checkout"),
    );
    expect(checkoutSteps.length).toBe(1);
    const checkoutStep = checkoutSteps[0];
    expect(checkoutStep).toBeDefined();
    expect(checkoutStep?.with?.ref).toBe(
      ["$", "{{ github.event.repository.default_branch }}"].join(""),
    );

    for (const step of workflow.jobs?.evaluate?.steps ?? []) {
      const stepRef = step.with?.ref;
      if (typeof stepRef === "string") {
        expect(stepRef).not.toContain("github.event.pull_request.head");
      }
    }

    const assertStep = (workflow.jobs?.evaluate?.steps ?? []).find(
      (step) => step.name === "Assert trusted default branch checkout",
    );
    expect(assertStep).toBeDefined();
  });

  it("verifies producer workflow files declare names matching on.workflow_run.workflows with exact casing", () => {
    const rawWorkflow = readFileSync(`${workflowDirectory}/merge-verdict.yml`, "utf8");
    const workflow = parse(rawWorkflow) as WorkflowDefinition;
    const declaredWorkflows = workflow.on?.workflow_run?.workflows ?? [];
    const producerFiles = [
      "ci.yml",
      "coverage.yml",
      "codeql.yml",
      "deepseek-review.yml",
      "pr-agent.yml",
    ];
    const producerNames = producerFiles.map((file) => {
      const parsed = parse(readFileSync(`${workflowDirectory}/${file}`, "utf8")) as {
        name?: string;
      };
      return parsed.name;
    });
    expect(new Set(producerNames)).toEqual(new Set(declaredWorkflows));
  });

  it("configures event triggers, review gates, and trusted checkout verification", () => {
    const raw = readFileSync(`${workflowDirectory}/merge-verdict.yml`, "utf8");
    const workflow = parse(raw) as {
      on?: {
        workflow_dispatch?: unknown;
        pull_request_target?: { types?: string[] };
        pull_request_review?: { types?: string[] };
        pull_request_review_comment?: { types?: string[] };
        issue_comment?: { types?: string[] };
        check_run?: { types?: string[] };
        workflow_run?: { types?: string[] };
      };
      jobs?: {
        "resolve-head"?: { if?: string };
        evaluate?: {
          steps?: Array<{
            name?: string;
            run?: string;
            env?: Record<string, string>;
          }>;
        };
      };
    };

    expect(workflow.on?.pull_request_target).toBeUndefined();
    expect(Object.keys(workflow.on ?? {}).sort()).toEqual([
      "check_run",
      "issue_comment",
      "pull_request_review",
      "pull_request_review_comment",
      "workflow_dispatch",
      "workflow_run",
    ]);
    expect(workflow.on?.pull_request_review?.types).toEqual(["submitted", "edited", "dismissed"]);
    expect(workflow.on?.pull_request_review_comment?.types).toEqual([
      "created",
      "edited",
      "deleted",
    ]);
    expect(workflow.on?.issue_comment?.types).toEqual(["created", "edited", "deleted"]);
    expect(workflow.on?.check_run?.types).toEqual(["completed"]);
    expect(workflow.on?.workflow_run?.types).toEqual(["completed"]);

    const resolveIf = workflow.jobs?.["resolve-head"]?.if ?? "";
    expect(resolveIf).toContain(
      "((github.event_name != 'pull_request_review' && github.event_name != 'pull_request_review_comment') ||",
    );
    expect(resolveIf).toContain(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
    expect(resolveIf).toContain("!endsWith(github.event.comment.user.login, '[bot]')");
    expect(resolveIf).toContain("github.event.comment.user.login == github.event.sender.login");
    expect(resolveIf).toContain(
      'contains(fromJSON(\'["OWNER", "MEMBER", "COLLABORATOR"]\'), github.event.comment.author_association)',
    );
    expect(resolveIf.replace(/\s+/g, " ")).toContain(
      "(github.event.action == 'dismissed' && github.event.sender.type == 'User' && !endsWith(github.actor, '[bot]') && !endsWith(github.event.sender.login, '[bot]'))",
    );
    expect(resolveIf).toContain("github.event.review.user.login == github.event.sender.login");
    const allowedReviewerBotsJson = JSON.stringify([...ALLOWED_REVIEWER_BOTS]);
    expect(resolveIf).toContain("github.event.action != 'dismissed'");
    expect(resolveIf).toContain("github.event.review.user.type == 'Bot'");
    expect(resolveIf).toContain(
      `contains(fromJSON('${allowedReviewerBotsJson}'), github.event.review.user.login)`,
    );
    expect(resolveIf).toContain(
      `(!endsWith(github.actor, '[bot]') || contains(fromJSON('${allowedReviewerBotsJson}'), github.actor))`,
    );
    expect(resolveIf).toContain(
      `(github.event.sender.type != 'Bot' || contains(fromJSON('${allowedReviewerBotsJson}'), github.event.sender.login))`,
    );
    expect(resolveIf).toContain("!endsWith(github.event.review.user.login, '[bot]')");
    expect(resolveIf).toContain(
      'contains(fromJSON(\'["OWNER", "MEMBER", "COLLABORATOR"]\'), github.event.review.author_association)',
    );
    expect(resolveIf).toContain("github.event_name == 'workflow_run'");
    expect(resolveIf).toContain("github.event_name == 'check_run'");
    expect(resolveIf).toContain("github.event.check_run.name != 'merge-verdict'");
    expect(resolveIf).toContain("github.event.check_run.name != 'runner / merge-verdict'");
    expect(resolveIf).toContain("github.event.check_run.app.slug == null");
    expect(resolveIf).toContain("github.event.check_run.app.slug != 'github-actions'");
    expect(resolveIf).toContain("github.event.check_run.app.slug != 'GitHub-Actions'");
    expect(resolveIf).toContain("github.event.check_run.app.slug != 'merge-verdict'");
    expect(resolveIf).toContain("github.event.sender.type != 'Bot'");
    expect(resolveIf).toContain("github.actor != 'merge-verdict[bot]'");
    expect(resolveIf).toContain("github.actor != 'merge-verdict'");
    expect(resolveIf).toContain("github.actor != 'github-actions[bot]'");
    expect(resolveIf).toContain("github.actor != 'github-actions'");
    expect(resolveIf).toContain("github.actor != 'dependabot[bot]'");
    expect(resolveIf).toContain("github.actor != 'dependabot'");
    expect(resolveIf).toContain("github.event.pull_request.number != null");
    expect(resolveIf).toContain("github.event.check_run.pull_requests != null");
    expect(resolveIf).toContain(
      "github.event.check_run.pull_requests[0] != null && github.event.check_run.pull_requests[0].number != null && github.event.check_run.pull_requests[1] == null",
    );
    expect(resolveIf).toContain("github.event.workflow_run.pull_requests != null");
    expect(resolveIf).toContain(
      "github.event.workflow_run.pull_requests[0] != null && github.event.workflow_run.pull_requests[0].number != null && github.event.workflow_run.pull_requests[1] == null",
    );
    expect(resolveIf).toContain("github.event.check_run.app.slug != ''");

    const rawWorkflow = readFileSync(`${workflowDirectory}/merge-verdict.yml`, "utf8");
    expect(rawWorkflow).not.toContain("github.run_id");
    expect(rawWorkflow).toContain("github.event.check_run.pull_requests != null");
    expect(rawWorkflow).toContain("github.event.check_run.pull_requests[0] != null");
    expect(rawWorkflow).toContain("github.event.check_run.pull_requests[0].number != null");
    expect(rawWorkflow).toContain("github.event.check_run.pull_requests[1] == null");
    expect(rawWorkflow).toContain("github.event.workflow_run.pull_requests != null");
    expect(rawWorkflow).toContain("github.event.workflow_run.pull_requests[0] != null");
    expect(rawWorkflow).toContain("github.event.workflow_run.pull_requests[0].number != null");
    expect(rawWorkflow).toContain("github.event.workflow_run.pull_requests[1] == null");
    expect(rawWorkflow).toContain(
      "github.event.issue.pull_request != null && github.event.issue.number != null",
    );
    expect(resolveIf).toContain(
      "github.event.workflow_run.head_repository.full_name == github.repository",
    );
    const gatedWorkflowNames = resolveIf.match(
      /contains\(fromJSON\('([^']+)'\),\s*github\.event\.workflow_run\.name\)/,
    )?.[1];
    expect(gatedWorkflowNames).toBeDefined();
    if (gatedWorkflowNames !== undefined) {
      expect(JSON.parse(gatedWorkflowNames)).toEqual([...ALLOWED_WORKFLOW_RUN_NAMES]);
    }

    const parsedWorkflowForConcurrency = parse(rawWorkflow) as {
      jobs?: {
        evaluate?: { concurrency?: { group?: string; "cancel-in-progress"?: boolean } };
      };
    };
    expect(parsedWorkflowForConcurrency.jobs?.evaluate?.concurrency).toEqual({
      group: ["merge-verdict-publisher-$", "{{ needs.resolve-head.outputs.sha }}"].join(""),
      "cancel-in-progress": false,
    });
    expect(resolveIf).toContain("github.event.check_run.name != 'merge-verdict'");
    expect(resolveIf).toContain("github.event.check_run.app.slug != 'merge-verdict'");
    expect(resolveIf).toContain("github.event.sender.type != 'Bot'");

    const assertStep = (workflow.jobs?.evaluate?.steps ?? []).find(
      (step) => step.name === "Assert trusted default branch checkout",
    );
    expect(assertStep).toBeDefined();
    expect(assertStep?.run?.trim()).toBe("bash scripts/assert-default-branch.sh");
    expect(assertStep?.env).toEqual({
      DEFAULT_BRANCH: ["$", "{{ github.event.repository.default_branch }}"].join(""),
      EXPECTED_REPOSITORY: ["$", "{{ github.repository }}"].join(""),
    });
  });

  it("models resolver PR selection across edge cases", () => {
    const allowedWorkflowRuns = new Set([
      "ci",
      "coverage",
      "CodeQL",
      "DeepSeek Review",
      "PR-Agent",
    ]);
    function resolvePullRequestNumber(input: {
      inputs?: { pull_request_number?: string | null };
      repository?: string;
      event?: {
        sender?: { type?: string | null };
        pull_request?: { number?: number | null };
        issue?: { pull_request?: Record<string, unknown> | null; number?: number | null };
        check_run?: {
          name?: string | null;
          app?: { slug?: string | null } | null;
          pull_requests?: Array<{ number?: number | null }> | null;
        };
        workflow_run?: {
          name?: string | null;
          head_repository?: { full_name?: string | null } | null;
          pull_requests?: Array<{ number?: number | null }> | null;
        };
      };
    }): string | null {
      const repoName = input.repository ?? "gordonpn/merge-verdict";
      const checkRun = input.event?.check_run;
      const workflowRun = input.event?.workflow_run;
      const prNumber =
        input.inputs?.pull_request_number ||
        input.event?.pull_request?.number ||
        (input.event?.issue?.pull_request != null &&
          input.event?.issue?.number != null &&
          input.event.issue.number) ||
        (checkRun != null &&
          checkRun.name !== "merge-verdict" &&
          checkRun.name !== "runner / merge-verdict" &&
          (checkRun.app == null ||
            checkRun.app.slug == null ||
            (checkRun.app.slug !== "github-actions" &&
              checkRun.app.slug !== "GitHub-Actions" &&
              checkRun.app.slug !== "merge-verdict")) &&
          (input.event?.sender?.type !== "Bot" ||
            (checkRun.app != null && checkRun.app.slug != null && checkRun.app.slug !== "")) &&
          checkRun.pull_requests != null &&
          checkRun.pull_requests[0] != null &&
          checkRun.pull_requests[0].number != null &&
          checkRun.pull_requests[1] == null &&
          checkRun.pull_requests[0].number) ||
        (workflowRun != null &&
          workflowRun.head_repository?.full_name === repoName &&
          allowedWorkflowRuns.has(workflowRun.name ?? "") &&
          workflowRun.pull_requests != null &&
          workflowRun.pull_requests[0] != null &&
          workflowRun.pull_requests[0].number != null &&
          workflowRun.pull_requests[1] == null &&
          workflowRun.pull_requests[0].number) ||
        null;

      return prNumber === null ? null : String(prNumber);
    }

    expect(
      resolvePullRequestNumber({
        event: { check_run: { pull_requests: [] } },
      }),
    ).toBeNull();
    expect(
      resolvePullRequestNumber({
        event: { check_run: { pull_requests: [{ number: 1 }, { number: 2 }] } },
      }),
    ).toBeNull();
    expect(
      resolvePullRequestNumber({
        event: { check_run: { pull_requests: [{ number: null }] } },
      }),
    ).toBeNull();
    expect(
      resolvePullRequestNumber({
        event: { issue: { pull_request: null, number: 154 } },
      }),
    ).toBeNull();
    expect(
      resolvePullRequestNumber({
        event: { check_run: { pull_requests: [{ number: 154 }] } },
      }),
    ).toBe("154");
    expect(
      resolvePullRequestNumber({
        event: {
          check_run: {
            name: "ci / test",
            app: { slug: "github-actions" },
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBeNull();
    expect(
      resolvePullRequestNumber({
        event: {
          workflow_run: {
            name: "unlisted-workflow",
            head_repository: { full_name: "gordonpn/merge-verdict" },
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBeNull();
    expect(
      resolvePullRequestNumber({
        event: {
          workflow_run: {
            name: "ci",
            head_repository: { full_name: "attacker/merge-verdict" },
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBeNull();
    expect(
      resolvePullRequestNumber({
        event: {
          check_run: {
            name: "Custom Policy Check",
            app: { slug: "merge-verdict" },
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBeNull();
    expect(
      resolvePullRequestNumber({
        event: {
          sender: { type: "Bot" },
          check_run: {
            name: "custom-ci / test",
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBeNull();
    expect(
      resolvePullRequestNumber({
        event: {
          sender: { type: "Bot" },
          check_run: {
            name: "codecov/patch",
            app: { slug: "codecov" },
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBe("154");
    expect(
      resolvePullRequestNumber({
        event: {
          workflow_run: {
            name: "ci",
            head_repository: { full_name: "gordonpn/merge-verdict" },
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBe("154");
  });

  it("maintains parity between extractPullRequestNumber and workflow PR resolution", () => {
    const testCases: Array<{
      description: string;
      inputs?: { pull_request_number?: string | null };
      payload: Record<string, unknown>;
      expectedPr: number | null;
    }> = [
      {
        description: "check_run with single PR",
        payload: { check_run: { pull_requests: [{ number: 154 }] } },
        expectedPr: 154,
      },
      {
        description: "check_run from github-actions app",
        payload: {
          check_run: {
            name: "ci / test",
            app: { slug: "github-actions" },
            pull_requests: [{ number: 154 }],
          },
        },
        expectedPr: null,
      },
      {
        description: "check_run from merge-verdict app",
        payload: {
          check_run: {
            name: "Custom Policy Check",
            app: { slug: "merge-verdict" },
            pull_requests: [{ number: 154 }],
          },
        },
        expectedPr: null,
      },
      {
        description: "check_run from unattributed bot sender",
        payload: {
          sender: { login: "unrelated[bot]", type: "Bot" },
          check_run: {
            name: "custom-ci / test",
            pull_requests: [{ number: 154 }],
          },
        },
        expectedPr: null,
      },
      {
        description: "check_run for self merge-verdict check",
        payload: {
          check_run: { name: "merge-verdict", pull_requests: [{ number: 154 }] },
        },
        expectedPr: null,
      },
      {
        description: "check_run with empty pull_requests",
        payload: { check_run: { pull_requests: [] } },
        expectedPr: null,
      },
      {
        description: "check_run with multiple pull_requests",
        payload: { check_run: { pull_requests: [{ number: 10 }, { number: 20 }] } },
        expectedPr: null,
      },
      {
        description: "workflow_run with single PR and matching base repository",
        payload: {
          repository: { full_name: "gordonpn/merge-verdict" },
          workflow_run: {
            name: "ci",
            head_repository: { full_name: "gordonpn/merge-verdict" },
            pull_requests: [{ number: 154 }],
          },
        },
        expectedPr: 154,
      },
      {
        description: "workflow_run with mismatched workflow casing",
        payload: {
          repository: { full_name: "gordonpn/merge-verdict" },
          workflow_run: {
            name: "CI",
            head_repository: { full_name: "gordonpn/merge-verdict" },
            pull_requests: [{ number: 154 }],
          },
        },
        expectedPr: null,
      },
      {
        description: "workflow_run missing head_repository",
        payload: {
          repository: { full_name: "gordonpn/merge-verdict" },
          workflow_run: { name: "ci", pull_requests: [{ number: 154 }] },
        },
        expectedPr: null,
      },
      {
        description: "workflow_run missing repository",
        payload: {
          workflow_run: {
            name: "ci",
            head_repository: { full_name: "gordonpn/merge-verdict" },
            pull_requests: [{ number: 154 }],
          },
        },
        expectedPr: null,
      },
      {
        description: "workflow_run from fork head_repository",
        payload: {
          repository: { full_name: "gordonpn/merge-verdict" },
          workflow_run: {
            name: "ci",
            head_repository: { full_name: "attacker/merge-verdict" },
            pull_requests: [{ number: 154 }],
          },
        },
        expectedPr: null,
      },
      {
        description: "workflow_run with unlisted workflow name",
        payload: { workflow_run: { name: "unlisted-workflow", pull_requests: [{ number: 154 }] } },
        expectedPr: null,
      },
      {
        description: "workflow_run with empty pull_requests",
        payload: { workflow_run: { name: "ci", pull_requests: [] } },
        expectedPr: null,
      },
      {
        description: "workflow_run with multiple pull_requests",
        payload: { workflow_run: { name: "ci", pull_requests: [{ number: 10 }, { number: 20 }] } },
        expectedPr: null,
      },
      {
        description: "pull_request event",
        payload: { pull_request: { number: 154 } },
        expectedPr: 154,
      },
      {
        description: "pull_request_review event",
        payload: { review: { id: 1, state: "commented" }, pull_request: { number: 154 } },
        expectedPr: 154,
      },
      {
        description: "pull_request_review_comment event",
        payload: { comment: { id: 2 }, pull_request: { number: 154 } },
        expectedPr: 154,
      },
      {
        description: "issue_comment on pull request",
        payload: { issue: { pull_request: {}, number: 154 } },
        expectedPr: 154,
      },
      {
        description: "issue_comment on pure issue",
        payload: { issue: { number: 154 } },
        expectedPr: null,
      },
      {
        description: "workflow_dispatch with input",
        inputs: { pull_request_number: "154" },
        payload: {},
        expectedPr: 154,
      },
    ];

    const group = (
      parse(readFileSync(`${workflowDirectory}/merge-verdict.yml`, "utf8")) as {
        jobs?: {
          "resolve-head"?: { steps?: Array<{ env?: { PR_NUMBER?: string } }> };
          evaluate?: { concurrency?: { group?: string; "cancel-in-progress"?: boolean } };
        };
      }
    ).jobs?.["resolve-head"]?.steps?.[0]?.env?.PR_NUMBER;
    const expression = group?.match(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/)?.[1];
    if (expression === undefined) {
      throw new Error("resolver PR number is not a GitHub Actions expression");
    }
    const operands: string[] = [];
    let depth = 0;
    let start = 0;
    for (let index = 0; index < expression.length; index += 1) {
      const char = expression[index];
      if (char === "(") {
        depth += 1;
      } else if (char === ")") {
        depth -= 1;
      } else if (depth === 0 && expression.startsWith("||", index)) {
        operands.push(expression.slice(start, index).trim());
        start = index + 2;
        index += 1;
      }
    }
    operands.push(expression.slice(start).trim());
    expect(operands.map((operand) => operand.replace(/\s+/g, " "))).toEqual([
      "inputs.pull_request_number",
      "github.event.pull_request.number",
      "(github.event_name == 'issue_comment' && github.event.issue.number)",
      "(github.event_name == 'check_run' && github.event.check_run.pull_requests[0].number)",
      "(github.event_name == 'workflow_run' && github.event.workflow_run.pull_requests[0].number)",
    ]);
    for (const testCase of testCases) {
      const extracted = extractPullRequestNumber(
        testCase.inputs?.pull_request_number ?? undefined,
        testCase.payload,
      );
      expect(extracted, `${testCase.description} extracted PR`).toBe(testCase.expectedPr);
    }
  });

  it("gates workflow_dispatch without null coercion and reports errors across output, summary, and API failures", async () => {
    const { chmodSync, copyFileSync, existsSync, mkdirSync } = await import("node:fs");
    const raw = readFileSync(`${workflowDirectory}/merge-verdict.yml`, "utf8");
    const workflow = parse(raw) as {
      jobs?: {
        "resolve-head"?: {
          if?: string;
          outputs?: Record<string, string>;
          steps?: Array<{ run?: string }>;
        };
      };
    };

    const resolveHead = workflow.jobs?.["resolve-head"];
    expect(resolveHead?.outputs).toEqual({
      sha: ["$", "{{ steps.head.outputs.sha }}"].join(""),
      error: ["$", "{{ steps.head.outputs.error }}"].join(""),
      base_sha: ["$", "{{ steps.bundle-digest.outputs.base_sha }}"].join(""),
      artifact_name: ["$", "{{ steps.bundle-digest.outputs.artifact_name }}"].join(""),
      bundle_sha256: ["$", "{{ steps.bundle-digest.outputs.sha256 }}"].join(""),
    });

    const resolveIf = resolveHead?.if ?? "";
    expect(resolveIf).toContain("github.event_name == 'workflow_dispatch'");
    expect(resolveIf).not.toContain("inputs.pull_request_number != null");
    // Self-bot actors remain excluded even on workflow_dispatch to prevent recursive dispatch loops.
    expect(resolveIf).toContain(
      "(github.event_name == 'workflow_run' || github.event_name == 'check_run' ||\n  (github.actor != 'merge-verdict[bot]'",
    );
    expect(resolveIf).toContain("github.actor != 'github-actions[bot]'");
    expect(resolveIf).toContain("github.actor != 'dependabot[bot]'");

    const resolveScript = resolveHead?.steps?.[0]?.run;
    expect(resolveScript).toBeDefined();
    if (resolveScript === undefined) {
      return;
    }
    expect(resolveScript).toContain('>> "$GITHUB_STEP_SUMMARY"');
    expect(resolveScript).toContain('>> "$GITHUB_OUTPUT"');

    const formatExpectedSummary = (reason: string): string =>
      [
        "## Merge Verdict: ERROR",
        "",
        "- **Stage:** Pre-evaluation head resolution",
        `- **Reason:** ${reason}`,
        "- **Check Run:** Not published (no trusted pull request head could be resolved)",
        "",
      ].join("\n");

    const tempDir = mkdtempSync(join(tmpdir(), "merge-verdict-resolve-head-"));
    try {
      const binDir = join(tempDir, "bin");
      mkdirSync(binDir);
      const fixturesDir = join(workflowDirectory, "..", "..", "tests", "fixtures", "resolve-head");
      const ghStubPath = join(binDir, "gh");
      const sleepStubPath = join(binDir, "sleep");
      copyFileSync(join(fixturesDir, "gh-stub.sh"), ghStubPath);
      copyFileSync(join(fixturesDir, "sleep-stub.sh"), sleepStubPath);
      chmodSync(ghStubPath, 0o755);
      chmodSync(sleepStubPath, 0o755);

      let caseIndex = 0;
      const runResolveScript = (options: {
        prNumber: string;
        includeSummary?: boolean;
        extraEnv?: Record<string, string>;
      }) => {
        caseIndex += 1;
        const caseDir = join(tempDir, `case-${caseIndex}`);
        mkdirSync(caseDir);
        const outputPath = join(caseDir, "output.txt");
        const summaryPath = join(caseDir, "summary.md");
        const ghLogPath = join(caseDir, "gh.log");
        const sleepLogPath = join(caseDir, "sleep.log");
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          GITHUB_OUTPUT: outputPath,
          GITHUB_REPOSITORY: "gordonpn/merge-verdict",
          PR_NUMBER: options.prNumber,
          GITHUB_EVENT_NAME: "pull_request",
          STUB_GH_LOG: ghLogPath,
          STUB_SLEEP_LOG: sleepLogPath,
          ...options.extraEnv,
        };
        if (options.includeSummary === false) {
          delete env.GITHUB_STEP_SUMMARY;
        } else {
          env.GITHUB_STEP_SUMMARY = summaryPath;
        }
        const result = spawnSync("bash", ["-euo", "pipefail", "-c", resolveScript], {
          encoding: "utf8",
          env,
        });
        return {
          result,
          outputPath,
          summaryPath,
          ghLogPath,
          sleepLogPath,
        };
      };

      const invalidMessage = "Expected a canonical positive pull request number.";
      const dispatchMessage = "workflow_dispatch requires a canonical pull_request_number.";
      for (const invalidPr of ["0", "", "abc"]) {
        const run = runResolveScript({ prNumber: invalidPr });
        expect(run.result.status).toBe(1);
        expect(run.result.stdout).toContain(`::error::${invalidMessage}`);
        expect(readFileSync(run.outputPath, "utf8")).toBe(`error=${invalidMessage}\n`);
        expect(readFileSync(run.summaryPath, "utf8")).toBe(formatExpectedSummary(invalidMessage));
      }

      const falseNumberRun = runResolveScript({ prNumber: "false" });
      expect(falseNumberRun.result.status).toBe(1);
      expect(falseNumberRun.result.stdout).toContain(`::error::${invalidMessage}`);
      expect(readFileSync(falseNumberRun.outputPath, "utf8")).toBe(`error=${invalidMessage}\n`);

      const dispatchRun = runResolveScript({
        prNumber: "false",
        extraEnv: { GITHUB_EVENT_NAME: "workflow_dispatch" },
      });
      expect(dispatchRun.result.status).toBe(1);
      expect(dispatchRun.result.stdout).toContain(`::error::${dispatchMessage}`);
      expect(readFileSync(dispatchRun.outputPath, "utf8")).toBe(`error=${dispatchMessage}\n`);
      expect(readFileSync(dispatchRun.summaryPath, "utf8")).toBe(
        formatExpectedSummary(dispatchMessage),
      );

      const noSummaryRun = runResolveScript({ prNumber: "0", includeSummary: false });
      expect(noSummaryRun.result.status).toBe(1);
      expect(noSummaryRun.result.stdout).toContain(`::error::${invalidMessage}`);
      expect(readFileSync(noSummaryRun.outputPath, "utf8")).toBe(`error=${invalidMessage}\n`);
      expect(existsSync(noSummaryRun.summaryPath)).toBe(false);

      const apiFailureMessage =
        "Unable to resolve the PR head. Verify PR access or redispatch after GitHub recovers.";
      const nonRetryableRun = runResolveScript({
        prNumber: "296",
        extraEnv: {
          STUB_GH_EXIT: "1",
          STUB_GH_STDERR: "gh: Not Found (HTTP 404)",
        },
      });
      expect(nonRetryableRun.result.status).toBe(1);
      expect(nonRetryableRun.result.stdout).toContain(`::error::${apiFailureMessage}`);
      expect(nonRetryableRun.result.stderr).toContain("gh: Not Found (HTTP 404)");
      expect(readFileSync(nonRetryableRun.outputPath, "utf8")).toBe(`error=${apiFailureMessage}\n`);
      expect(readFileSync(nonRetryableRun.summaryPath, "utf8")).toBe(
        formatExpectedSummary(apiFailureMessage),
      );
      expect(readFileSync(nonRetryableRun.ghLogPath, "utf8").trim().split("\n")).toHaveLength(1);

      const retryExhaustedRun = runResolveScript({
        prNumber: "296",
        extraEnv: {
          STUB_GH_EXIT: "1",
          STUB_GH_STDERR: "gh: Bad Gateway (HTTP 502)",
        },
      });
      expect(retryExhaustedRun.result.status).toBe(1);
      expect(retryExhaustedRun.result.stdout).toContain(`::error::${apiFailureMessage}`);
      expect(retryExhaustedRun.result.stderr).toContain("gh: Bad Gateway (HTTP 502)");
      expect(readFileSync(retryExhaustedRun.outputPath, "utf8")).toBe(
        `error=${apiFailureMessage}\n`,
      );
      expect(readFileSync(retryExhaustedRun.summaryPath, "utf8")).toBe(
        formatExpectedSummary(apiFailureMessage),
      );
      expect(readFileSync(retryExhaustedRun.ghLogPath, "utf8").trim().split("\n")).toHaveLength(3);
      expect(readFileSync(retryExhaustedRun.sleepLogPath, "utf8").trim().split("\n")).toEqual([
        "1",
        "2",
      ]);

      const invalidShaMessage = "GitHub did not return a valid pull request head SHA.";
      const invalidShaRun = runResolveScript({
        prNumber: "296",
        extraEnv: {
          STUB_GH_EXIT: "0",
          STUB_GH_STDOUT: "not-a-40-char-sha",
        },
      });
      expect(invalidShaRun.result.status).toBe(1);
      expect(invalidShaRun.result.stdout).toContain(`::error::${invalidShaMessage}`);
      expect(readFileSync(invalidShaRun.outputPath, "utf8")).toBe(`error=${invalidShaMessage}\n`);
      expect(readFileSync(invalidShaRun.summaryPath, "utf8")).toBe(
        formatExpectedSummary(invalidShaMessage),
      );

      const validSha = "0123456789abcdef0123456789abcdef01234567";
      const validShaRun = runResolveScript({
        prNumber: "296",
        extraEnv: {
          STUB_GH_EXIT: "0",
          STUB_GH_STDOUT: validSha,
        },
      });
      expect(validShaRun.result.status).toBe(0);
      expect(readFileSync(validShaRun.outputPath, "utf8")).toBe(`sha=${validSha}\n`);
      expect(existsSync(validShaRun.summaryPath)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("builds and digests dist/action.js in resolve-head outside the evaluate lock", () => {
    const rawWorkflow = readFileSync(`${workflowDirectory}/merge-verdict.yml`, "utf8");
    const workflow = parse(rawWorkflow) as {
      jobs?: {
        "resolve-head"?: {
          permissions?: Record<string, string>;
          outputs?: Record<string, string>;
          steps?: Array<{
            id?: string;
            name?: string;
            uses?: string;
            run?: string;
            env?: Record<string, string>;
            with?: Record<string, unknown>;
          }>;
        };
        evaluate?: {
          steps?: Array<{
            id?: string;
            name?: string;
            uses?: string;
            run?: string;
            env?: Record<string, string>;
            with?: Record<string, unknown>;
          }>;
        };
      };
    };

    const resolveHead = workflow.jobs?.["resolve-head"];
    const resolveSteps = resolveHead?.steps ?? [];
    expect(resolveHead?.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
    });
    expect(resolveHead?.outputs?.base_sha).toBe(
      ["$", "{{ steps.bundle-digest.outputs.base_sha }}"].join(""),
    );
    expect(resolveHead?.outputs?.artifact_name).toBe(
      ["$", "{{ steps.bundle-digest.outputs.artifact_name }}"].join(""),
    );
    expect(resolveHead?.outputs?.bundle_sha256).toBe(
      ["$", "{{ steps.bundle-digest.outputs.sha256 }}"].join(""),
    );
    expect(resolveSteps[0]?.id).toBe("head");

    const resolveCheckoutIndex = resolveSteps.findIndex((step) =>
      step.uses?.startsWith("actions/checkout"),
    );
    const resolveAssertIndex = resolveSteps.findIndex(
      (step) => step.name === "Assert trusted default branch checkout",
    );
    const installIndex = resolveSteps.findIndex((step) =>
      step.run?.includes("pnpm install --frozen-lockfile"),
    );
    const buildIndex = resolveSteps.findIndex((step) => step.run?.includes("pnpm run build"));
    const digestIndex = resolveSteps.findIndex((step) => step.id === "bundle-digest");
    const uploadIndex = resolveSteps.findIndex((step) =>
      step.uses?.startsWith("actions/upload-artifact"),
    );

    expect(resolveCheckoutIndex).toBeGreaterThan(0);
    expect(resolveAssertIndex).toBe(resolveCheckoutIndex + 1);
    expect(installIndex).toBeGreaterThan(resolveAssertIndex);
    expect(buildIndex).toBeGreaterThan(installIndex);
    expect(digestIndex).toBeGreaterThan(buildIndex);
    const digestRun = resolveSteps[digestIndex]?.run ?? "";
    expect(digestRun).toContain("sha256sum dist/action.js");
    expect(digestRun).toContain("git rev-parse HEAD");
    expect(digestRun).toContain("sha256=%s");
    expect(digestRun).toContain("base_sha=%s");
    expect(digestRun).toContain("artifact_name=merge-verdict-bundle-%s");
    expect(uploadIndex).toBeGreaterThan(digestIndex);
    expect(resolveSteps[uploadIndex]?.with).toMatchObject({
      name: ["$", "{{ steps.bundle-digest.outputs.artifact_name }}"].join(""),
      path: "dist/action.js",
      "if-no-files-found": "error",
      overwrite: true,
      "retention-days": 30,
    });

    const evaluateSteps = workflow.jobs?.evaluate?.steps ?? [];
    expect(
      evaluateSteps.some(
        (step) =>
          step.run?.includes("pnpm install") ||
          step.run?.includes("pnpm run build") ||
          step.uses?.startsWith("pnpm/action-setup"),
      ),
    ).toBe(false);

    const downloadIndex = evaluateSteps.findIndex((step) =>
      step.uses?.startsWith("actions/download-artifact"),
    );
    const verifyIndex = evaluateSteps.findIndex((step) => step.run?.includes("sha256sum -c -"));
    const runActionIndex = evaluateSteps.findIndex((step) => step.uses === "./");

    expect(downloadIndex).toBeGreaterThan(-1);
    expect(evaluateSteps[downloadIndex]?.with).toMatchObject({
      name: ["$", "{{ needs.resolve-head.outputs.artifact_name }}"].join(""),
      path: "dist",
    });
    expect(verifyIndex).toBeGreaterThan(downloadIndex);
    expect(evaluateSteps[verifyIndex]?.env?.BUNDLE_SHA256).toBe(
      ["$", "{{ needs.resolve-head.outputs.bundle_sha256 }}"].join(""),
    );
    expect(evaluateSteps[verifyIndex]?.env?.BUNDLE_BASE_SHA).toBe(
      ["$", "{{ needs.resolve-head.outputs.base_sha }}"].join(""),
    );
    const verifyRun = evaluateSteps[verifyIndex]?.run ?? "";
    expect(verifyRun).toContain("set -euo pipefail");
    expect(verifyRun).toContain('git rev-parse HEAD)" == "$BUNDLE_BASE_SHA"');
    expect(runActionIndex).toBeGreaterThan(verifyIndex);

    for (const step of [...resolveSteps, ...evaluateSteps]) {
      if (step.uses && !step.uses.startsWith("./")) {
        expect(step.uses).toMatch(/@[a-f0-9]{40}(?:\s+#.*)?$/i);
      }
    }
  });
});
