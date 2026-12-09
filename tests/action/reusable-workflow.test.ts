import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const reusableWorkflowPath = fileURLToPath(
  new URL("../../.github/workflows/reusable-merge-verdict.yml", import.meta.url),
);

interface WorkflowCallInput {
  readonly description?: string;
  readonly required?: boolean;
  readonly type?: string;
  readonly default?: string | boolean;
}

interface WorkflowStep {
  readonly id?: string;
  readonly name?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly env?: Record<string, string>;
  readonly with?: Record<string, unknown>;
}

interface ReusableWorkflow {
  readonly name?: string;
  readonly permissions?: Record<string, string>;
  readonly on?: {
    readonly workflow_call?: {
      readonly inputs?: Record<string, WorkflowCallInput>;
      readonly secrets?: Record<string, { readonly required?: boolean }>;
    };
  };
  readonly jobs?: {
    readonly "resolve-head"?: {
      readonly if?: string;
      readonly permissions?: Record<string, string>;
      readonly outputs?: Record<string, string>;
      readonly steps?: ReadonlyArray<WorkflowStep>;
    };
    readonly evaluate?: {
      readonly if?: string;
      readonly needs?: string | readonly string[];
      readonly permissions?: Record<string, string>;
      readonly concurrency?: {
        readonly group?: string;
        readonly "cancel-in-progress"?: boolean;
      };
      readonly steps?: ReadonlyArray<WorkflowStep>;
    };
  };
}

function runShellScript(script: string, env: Record<string, string>): boolean {
  try {
    execFileSync("bash", ["-c", script], {
      env: { ...process.env, ...env },
      stdio: "pipe",
    });
    return true;
  } catch {
    return false;
  }
}

describe("reusable merge-verdict workflow", () => {
  it("exposes workflow_call onboarding inputs, required runtime_ref, and full collector permissions", () => {
    const workflow = parse(readFileSync(reusableWorkflowPath, "utf8")) as ReusableWorkflow;
    const callConfig = workflow.on?.workflow_call;

    expect(workflow.name).toBe("reusable-merge-verdict");
    expect(workflow.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
      checks: "write",
      statuses: "read",
      issues: "read",
      actions: "read",
    });
    expect(callConfig?.inputs?.allowed_workflows).toMatchObject({
      required: false,
      type: "string",
      default: "",
    });
    expect(callConfig?.inputs?.config_path).toMatchObject({
      required: false,
      type: "string",
      default: ".github/merge-verdict.yml",
    });
    expect(callConfig?.inputs?.fail_fast).toMatchObject({
      required: false,
      type: "boolean",
      default: false,
    });
    expect(callConfig?.inputs?.pull_request_number).toMatchObject({
      required: false,
      type: "string",
      default: "",
    });
    expect(callConfig?.inputs?.runtime_ref).toMatchObject({
      required: true,
      type: "string",
    });
    expect(callConfig?.inputs?.runtime_repository).toBeUndefined();
    expect(callConfig?.secrets?.approval_token).toMatchObject({
      required: false,
    });
  });

  it("excludes self-workflows in workflow_run gate without hardcoding consumer CI names", () => {
    const workflow = parse(readFileSync(reusableWorkflowPath, "utf8")) as ReusableWorkflow;
    const gate = workflow.jobs?.["resolve-head"]?.if ?? "";

    expect(gate).toContain("github.event.workflow_run.name != 'merge-verdict'");
    expect(gate).toContain("github.event.workflow_run.name != 'runner / merge-verdict'");
    expect(gate).toContain("github.event.workflow_run.name != github.workflow");
    expect(gate).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(gate).toContain("github.event_name != 'pull_request'");
    expect(gate).toContain(
      "github.event.workflow_run.head_repository.full_name == github.repository",
    );
    expect(gate).not.toContain("DeepSeek Review");
    expect(gate).not.toContain("PR-Agent");
  });

  it("serializes evaluate after resolve-head, validates runtime SHA, invalidates check, and pins external actions", () => {
    const workflow = parse(readFileSync(reusableWorkflowPath, "utf8")) as ReusableWorkflow;
    const resolveHead = workflow.jobs?.["resolve-head"];
    const evaluate = workflow.jobs?.evaluate;
    const resolveSteps = resolveHead?.steps ?? [];
    const evaluateSteps = evaluate?.steps ?? [];

    expect(evaluate?.needs).toBe("resolve-head");
    expect(evaluate?.if).toBe(["$", "{{ needs.resolve-head.result == 'success' }}"].join(""));
    expect(evaluate?.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
      checks: "write",
      statuses: "read",
      issues: "read",
      actions: "read",
    });
    expect(evaluate?.concurrency).toEqual({
      group: ["merge-verdict-publisher-", "$", "{{ needs.resolve-head.outputs.sha }}"].join(""),
      "cancel-in-progress": false,
    });

    const headStep = resolveSteps.find((step) => step.id === "head");
    expect(headStep?.run).toContain("HTTP 403");
    expect(headStep?.run).toContain("rate limit");
    expect(headStep?.run).toContain("workflow_dispatch requires a canonical pull_request_number.");

    const validateStep = resolveSteps.find((step) => step.name === "Validate runtime reference");
    expect(validateStep?.env?.RUNTIME_REF).toBe(["$", "{{ inputs.runtime_ref }}"].join(""));
    const validateScript = validateStep?.run ?? "";
    expect(runShellScript(validateScript, { RUNTIME_REF: "a".repeat(40) })).toBe(true);
    expect(runShellScript(validateScript, { RUNTIME_REF: "main" })).toBe(false);
    expect(runShellScript(validateScript, { RUNTIME_REF: "a".repeat(39) })).toBe(false);
    expect(runShellScript(validateScript, { RUNTIME_REF: "" })).toBe(false);

    const checkoutStep = resolveSteps.find((step) => step.uses?.startsWith("actions/checkout"));
    expect(checkoutStep?.with).toMatchObject({
      repository: "gordonpn/merge-verdict",
      ref: ["$", "{{ inputs.runtime_ref }}"].join(""),
      path: ".merge-verdict-runtime",
      "persist-credentials": false,
    });

    const bundleCheckStep = resolveSteps.find((step) => step.id === "bundle-check");
    expect(bundleCheckStep?.run).toContain(".merge-verdict-runtime/dist/action.js");

    const buildStep = resolveSteps.find((step) => step.name === "Build action bundle");
    expect(buildStep?.if).toBe("steps.bundle-check.outputs.prebuilt != 'true'");
    expect(buildStep?.run).toContain("pnpm run build");

    const digestStep = resolveSteps.find((step) => step.id === "bundle-digest");
    expect(digestStep?.run).toContain("GITHUB_RUN_ID");
    expect(digestStep?.run).toContain("GITHUB_RUN_ATTEMPT");
    expect(digestStep?.run).toContain("sha256:0:12");

    const invalidateIndex = evaluateSteps.findIndex(
      (step) => step.name === "Mark merge-verdict check in progress",
    );
    const runIndex = evaluateSteps.findIndex((step) => step.id === "merge-verdict");
    const finalizeIndex = evaluateSteps.findIndex(
      (step) => step.name === "Finalize merge-verdict check on unhandled failure",
    );
    expect(invalidateIndex).toBe(0);
    expect(runIndex).toBeGreaterThan(invalidateIndex);
    expect(finalizeIndex).toBeGreaterThan(runIndex);
    expect(evaluateSteps[invalidateIndex]?.run).toContain("status=in_progress");
    expect(evaluateSteps[finalizeIndex]?.if).toContain("failure()");
    expect(evaluateSteps[finalizeIndex]?.if).toContain("steps.merge-verdict.outputs.verdict == ''");
    expect(evaluateSteps[finalizeIndex]?.if).not.toContain("steps.merge-verdict.outcome");
    expect(evaluateSteps[finalizeIndex]?.run).toContain("conclusion=failure");

    const verifyStep = evaluateSteps.find((step) => step.run?.includes("sha256sum -c -"));
    expect(verifyStep?.env?.BUNDLE_SHA256).toBe(
      ["$", "{{ needs.resolve-head.outputs.bundle_sha256 }}"].join(""),
    );

    const runStep = evaluateSteps[runIndex];
    expect(runStep?.run).toBe("node dist/action.js");
    expect(runStep?.env).toEqual({
      "INPUT_GITHUB-TOKEN": ["$", "{{ github.token }}"].join(""),
      "INPUT_APPROVAL-TOKEN": ["$", "{{ secrets.approval_token }}"].join(""),
      "INPUT_CONFIG-PATH": ["$", "{{ inputs.config_path }}"].join(""),
      "INPUT_FAIL-FAST": ["$", "{{ inputs.fail_fast }}"].join(""),
      "INPUT_PULL-REQUEST-NUMBER": ["$", "{{ inputs.pull_request_number }}"].join(""),
      "INPUT_ALLOWED-WORKFLOWS": ["$", "{{ inputs.allowed_workflows }}"].join(""),
      MERGE_VERDICT_LOCKED_HEAD_SHA: ["$", "{{ needs.resolve-head.outputs.sha }}"].join(""),
    });

    for (const step of [...resolveSteps, ...evaluateSteps]) {
      if (step.uses && !step.uses.startsWith("./")) {
        expect(step.uses).toMatch(/@[a-f0-9]{40}(?:\s+#.*)?$/i);
      }
    }
  });
});
