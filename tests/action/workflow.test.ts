import { readdirSync, readFileSync } from "node:fs";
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

  it("pins actions/checkout to the default branch under pull_request_target", () => {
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
        pull_request_target?: { types?: string[] };
        pull_request_review?: { types?: string[] };
        pull_request_review_comment?: { types?: string[] };
        issue_comment?: { types?: string[] };
        check_run?: { types?: string[] };
        workflow_run?: { types?: string[] };
      };
      jobs?: {
        evaluate?: {
          if?: string;
          steps?: Array<{
            name?: string;
            run?: string;
            env?: Record<string, string>;
          }>;
        };
      };
    };

    expect(workflow.on?.pull_request_target?.types).toEqual([
      "opened",
      "synchronize",
      "reopened",
      "ready_for_review",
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

    const evaluateIf = workflow.jobs?.evaluate?.if ?? "";
    expect(evaluateIf).toContain(
      "((github.event_name != 'pull_request_review' && github.event_name != 'pull_request_review_comment') ||",
    );
    expect(evaluateIf).toContain(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
    expect(evaluateIf).toContain("!endsWith(github.event.comment.user.login, '[bot]')");
    expect(evaluateIf).toContain("github.event.comment.user.login == github.event.sender.login");
    expect(evaluateIf).toContain(
      'contains(fromJSON(\'["OWNER", "MEMBER", "COLLABORATOR"]\'), github.event.comment.author_association)',
    );
    expect(evaluateIf).toContain("github.event.action == 'dismissed'");
    expect(evaluateIf).toContain("github.event.sender.type == 'User'");
    expect(evaluateIf).toContain("!endsWith(github.event.sender.login, '[bot]')");
    expect(evaluateIf).toContain("github.event.review.user.login == github.event.sender.login");
    const allowedReviewerBotsJson = JSON.stringify([...ALLOWED_REVIEWER_BOTS]);
    expect(evaluateIf).toContain("github.event.action != 'dismissed'");
    expect(evaluateIf).toContain("github.event.review.user.type == 'Bot'");
    expect(evaluateIf).toContain(
      `contains(fromJSON('${allowedReviewerBotsJson}'), github.event.review.user.login)`,
    );
    expect(evaluateIf).toContain(
      `(!endsWith(github.actor, '[bot]') || contains(fromJSON('${allowedReviewerBotsJson}'), github.actor))`,
    );
    expect(evaluateIf).toContain(
      `(github.event.sender.type != 'Bot' || contains(fromJSON('${allowedReviewerBotsJson}'), github.event.sender.login))`,
    );
    expect(evaluateIf).toContain("!endsWith(github.event.review.user.login, '[bot]')");
    expect(evaluateIf).toContain(
      'contains(fromJSON(\'["OWNER", "MEMBER", "COLLABORATOR"]\'), github.event.review.author_association)',
    );
    expect(evaluateIf).toContain("github.event_name == 'workflow_run'");
    expect(evaluateIf).toContain("github.event_name == 'check_run'");
    expect(evaluateIf).toContain("github.event.check_run.name != 'merge-verdict'");
    expect(evaluateIf).toContain("github.event.check_run.name != 'runner / merge-verdict'");
    expect(evaluateIf).toContain("github.event.check_run.app.slug == null");
    expect(evaluateIf).toContain("github.event.check_run.app.slug != 'github-actions'");
    expect(evaluateIf).toContain("github.event.check_run.app.slug != 'GitHub-Actions'");
    expect(evaluateIf).toContain("github.event.check_run.app.slug != 'merge-verdict'");
    expect(evaluateIf).toContain("github.event.sender.type != 'Bot'");
    expect(evaluateIf).toContain("github.actor != 'merge-verdict[bot]'");
    expect(evaluateIf).toContain("github.actor != 'merge-verdict'");
    expect(evaluateIf).toContain("github.actor != 'github-actions[bot]'");
    expect(evaluateIf).toContain("github.actor != 'github-actions'");
    expect(evaluateIf).toContain("github.actor != 'dependabot[bot]'");
    expect(evaluateIf).toContain("github.actor != 'dependabot'");
    expect(evaluateIf).toContain("github.event.pull_request.number != null");
    expect(evaluateIf).toContain("github.event.check_run.pull_requests != null");
    expect(evaluateIf).toContain(
      "github.event.check_run.pull_requests[0] != null && github.event.check_run.pull_requests[0].number != null && github.event.check_run.pull_requests[1] == null",
    );
    expect(evaluateIf).toContain("github.event.workflow_run.pull_requests != null");
    expect(evaluateIf).toContain(
      "github.event.workflow_run.pull_requests[0] != null && github.event.workflow_run.pull_requests[0].number != null && github.event.workflow_run.pull_requests[1] == null",
    );
    expect(evaluateIf).toContain("github.event.check_run.app.slug != ''");

    const rawWorkflow = readFileSync(`${workflowDirectory}/merge-verdict.yml`, "utf8");
    expect(rawWorkflow).toContain("github.run_id");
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
    expect(evaluateIf).toContain(
      "github.event.workflow_run.head_repository.full_name == github.repository",
    );
    expect(evaluateIf).toContain(
      'contains(fromJSON(\'["ci", "coverage", "CodeQL", "DeepSeek Review", "PR-Agent"]\'), github.event.workflow_run.name)',
    );

    const parsedWorkflowForConcurrency = parse(rawWorkflow) as {
      jobs?: { evaluate?: { concurrency?: { group?: string } } };
    };
    const concurrencyGroup = parsedWorkflowForConcurrency.jobs?.evaluate?.concurrency?.group ?? "";
    expect(concurrencyGroup).toContain(
      "github.event.workflow_run.head_repository.full_name == github.repository",
    );
    expect(concurrencyGroup).toContain(
      'contains(fromJSON(\'["ci", "coverage", "CodeQL", "DeepSeek Review", "PR-Agent"]\'), github.event.workflow_run.name)',
    );
    expect(concurrencyGroup).toContain("github.event.check_run.name != 'merge-verdict'");
    expect(concurrencyGroup).toContain("github.event.check_run.app.slug != 'merge-verdict'");
    expect(concurrencyGroup).toContain("github.event.sender.type != 'Bot'");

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

  it("evaluates concurrency group expression semantics across edge cases", () => {
    const allowedWorkflowRuns = new Set([
      "ci",
      "coverage",
      "CodeQL",
      "DeepSeek Review",
      "PR-Agent",
    ]);
    function evaluateConcurrencyGroup(input: {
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
      run_id: string;
    }): string {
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
        input.run_id;

      return `merge-verdict-${prNumber}`;
    }

    const runId = "123456";
    expect(
      evaluateConcurrencyGroup({
        run_id: runId,
        event: { check_run: { pull_requests: [] } },
      }),
    ).toBe(`merge-verdict-${runId}`);
    expect(
      evaluateConcurrencyGroup({
        run_id: runId,
        event: { check_run: { pull_requests: [{ number: 1 }, { number: 2 }] } },
      }),
    ).toBe(`merge-verdict-${runId}`);
    expect(
      evaluateConcurrencyGroup({
        run_id: runId,
        event: { check_run: { pull_requests: [{ number: null }] } },
      }),
    ).toBe(`merge-verdict-${runId}`);
    expect(
      evaluateConcurrencyGroup({
        run_id: runId,
        event: { issue: { pull_request: null, number: 154 } },
      }),
    ).toBe(`merge-verdict-${runId}`);
    expect(
      evaluateConcurrencyGroup({
        run_id: runId,
        event: { check_run: { pull_requests: [{ number: 154 }] } },
      }),
    ).toBe("merge-verdict-154");
    expect(
      evaluateConcurrencyGroup({
        run_id: runId,
        event: {
          check_run: {
            name: "ci / test",
            app: { slug: "github-actions" },
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBe(`merge-verdict-${runId}`);
    expect(
      evaluateConcurrencyGroup({
        run_id: runId,
        event: {
          workflow_run: {
            name: "unlisted-workflow",
            head_repository: { full_name: "gordonpn/merge-verdict" },
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBe(`merge-verdict-${runId}`);
    expect(
      evaluateConcurrencyGroup({
        run_id: runId,
        event: {
          workflow_run: {
            name: "ci",
            head_repository: { full_name: "attacker/merge-verdict" },
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBe(`merge-verdict-${runId}`);
    expect(
      evaluateConcurrencyGroup({
        run_id: runId,
        event: {
          check_run: {
            name: "Custom Policy Check",
            app: { slug: "merge-verdict" },
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBe(`merge-verdict-${runId}`);
    expect(
      evaluateConcurrencyGroup({
        run_id: runId,
        event: {
          sender: { type: "Bot" },
          check_run: {
            name: "custom-ci / test",
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBe(`merge-verdict-${runId}`);
    expect(
      evaluateConcurrencyGroup({
        run_id: runId,
        event: {
          sender: { type: "Bot" },
          check_run: {
            name: "codecov/patch",
            app: { slug: "codecov" },
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBe("merge-verdict-154");
    expect(
      evaluateConcurrencyGroup({
        run_id: runId,
        event: {
          workflow_run: {
            name: "ci",
            head_repository: { full_name: "gordonpn/merge-verdict" },
            pull_requests: [{ number: 154 }],
          },
        },
      }),
    ).toBe("merge-verdict-154");
  });

  it("maintains parity between extractPullRequestNumber and concurrency group PR resolution", () => {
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
        jobs?: { evaluate?: { concurrency?: { group?: string } } };
      }
    ).jobs?.evaluate?.concurrency?.group;
    const expression = group?.match(/^merge-verdict-\$\{\{\s*([\s\S]*?)\s*\}\}$/)?.[1];
    if (expression === undefined) {
      throw new Error("concurrency group is not a merge-verdict expression");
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
      "(github.event.issue.pull_request != null && github.event.issue.number != null && github.event.issue.number)",
      expect.stringContaining("github.event.check_run.pull_requests[0].number"),
      expect.stringContaining("github.event.workflow_run.pull_requests[0].number"),
      "github.run_id",
    ]);
    expect(operands[3]).toContain("github.event.check_run.pull_requests != null");
    expect(operands[3]).toContain("github.event.check_run.pull_requests[1] == null");
    expect(operands[4]).toContain("github.event.workflow_run.pull_requests != null");
    expect(operands[4]).toContain("github.event.workflow_run.pull_requests[1] == null");

    for (const testCase of testCases) {
      const extracted = extractPullRequestNumber(
        testCase.inputs?.pull_request_number ?? undefined,
        testCase.payload,
      );
      expect(extracted, `${testCase.description} extracted PR`).toBe(testCase.expectedPr);
    }
  });
});
