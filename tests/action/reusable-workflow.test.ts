import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    readonly "report-head-failure"?: {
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
      required: true,
      type: "string",
    });
    expect(callConfig?.inputs?.pull_request_number?.default).toBeUndefined();
    expect(callConfig?.inputs?.check_name).toMatchObject({
      required: false,
      type: "string",
      default: "merge-verdict",
    });
    const workflowText = readFileSync(reusableWorkflowPath, "utf8");
    expect(workflowText).not.toContain("does not forward the caller event payload");
    expect(workflowText).not.toContain("does not receive the caller event");
    expect(workflowText).not.toContain("inputs.check_name");
    expect(callConfig?.inputs?.runtime_ref).toMatchObject({
      required: true,
      type: "string",
    });
    expect(callConfig?.inputs?.runtime_repository).toBeUndefined();
    expect(callConfig?.secrets?.approval_token).toMatchObject({
      required: false,
    });
  });

  it("delegates caller event and actor filtering without reading the caller event payload", () => {
    const workflow = parse(readFileSync(reusableWorkflowPath, "utf8")) as ReusableWorkflow;
    const gate = workflow.jobs?.["resolve-head"]?.if;
    const headStep = workflow.jobs?.["resolve-head"]?.steps?.find((step) => step.id === "head");

    expect(gate).toBeUndefined();
    expect(headStep?.env?.PR_NUMBER).toBe(["$", "{{ inputs.pull_request_number }}"].join(""));
    expect(headStep?.run).toContain("head.repo.full_name");
    expect(headStep?.run).toContain(".base.sha");
    expect(headStep?.run).not.toContain("github.event");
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
      group: [
        "merge-verdict-publisher-",
        "$",
        "{{ github.repository }}-",
        "$",
        "{{ needs.resolve-head.outputs.sha }}",
      ].join(""),
      "cancel-in-progress": false,
    });

    const headStep = resolveSteps.find((step) => step.id === "head");
    expect(headStep?.run).toContain("HTTP 403");
    expect(headStep?.run).toContain("rate limit");
    expect(headStep?.run).toContain(
      "reusable-merge-verdict requires a canonical pull_request_number.",
    );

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
    const checkoutIndex = resolveSteps.findIndex((step) =>
      step.uses?.startsWith("actions/checkout"),
    );
    const nodeIndex = resolveSteps.findIndex(
      (step) => step.name === "Setup Node.js for policy read",
    );
    const policyIndex = resolveSteps.findIndex((step) => step.id === "policy-check");
    const installIndex = resolveSteps.findIndex((step) => step.name === "Install dependencies");
    expect(nodeIndex).toBeGreaterThan(checkoutIndex);
    expect(policyIndex).toBeGreaterThan(nodeIndex);
    expect(installIndex).toBeGreaterThan(policyIndex);
    expect(resolveHead?.outputs?.check_name).toBe(
      ["$", "{{ steps.policy-check.outputs.check_name }}"].join(""),
    );
    const policyStep = resolveSteps[policyIndex];
    expect(policyStep?.env?.BASE_SHA).toBe(["$", "{{ steps.head.outputs.base_sha }}"].join(""));
    expect(policyStep?.env?.CONFIG_PATH).toBe(["$", "{{ inputs.config_path }}"].join(""));
    expect(policyStep?.run).toContain(["?ref=", "$", "{BASE_SHA}"].join(""));
    expect(policyStep?.run).toContain("read-required-check.mjs");
    expect(policyStep?.run).toContain("yaml@2.9.1");
    expect(policyStep?.run).toContain("map(@uri)");
    expect(policyStep?.run).toContain("for delay in 1 2 0");
    expect(policyStep?.run).not.toContain("check_name_pattern");
    expect(policyStep?.run).not.toContain("inputs.check_name");
    expect(
      readFileSync(fileURLToPath(new URL("../../pnpm-lock.yaml", import.meta.url)), "utf8"),
    ).toContain("\n  yaml@2.9.1:\n");
    expect(policyStep?.run).not.toContain("steps.head.outputs.sha");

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
    expect(evaluateSteps[invalidateIndex]?.env?.CHECK_NAME).toBe(
      ["$", "{{ needs.resolve-head.outputs.check_name }}"].join(""),
    );
    expect(evaluateSteps[invalidateIndex]?.run).toContain("status=in_progress");
    expect(evaluateSteps[invalidateIndex]?.run).toContain("--jq '.id'");
    expect(evaluateSteps[invalidateIndex]?.run).toContain('name="$CHECK_NAME"');
    expect(evaluateSteps[invalidateIndex]?.run).toContain('external_id="merge-verdict:');
    expect(evaluateSteps[invalidateIndex]?.run).toContain('"$CHECK_NAME" =~ [[:cntrl:]]');
    expect(evaluateSteps[invalidateIndex]?.run).not.toContain("check_name_pattern");
    expect(evaluateSteps[finalizeIndex]?.if).toBe(
      ["$", "{{ always() && steps.mark-in-progress.outcome == 'success' }}"].join(""),
    );
    expect(evaluateSteps[finalizeIndex]?.env?.VERDICT).toBe(
      ["$", "{{ steps.merge-verdict.outputs.verdict }}"].join(""),
    );
    const finalizeRun = evaluateSteps[finalizeIndex]?.run ?? "";
    const statusAt = finalizeRun.indexOf('"$status" == "completed"');
    const staleAt = finalizeRun.indexOf('"$VERDICT" == "STALE"');
    expect(statusAt).toBeGreaterThan(-1);
    expect(staleAt).toBeGreaterThan(statusAt);
    expect(finalizeRun).toContain(["check-runs/", "$", "{CHECK_ID}"].join(""));
    expect(finalizeRun).toContain("--method PATCH");
    expect(finalizeRun).toContain("conclusion=failure");
    expect(finalizeRun).toContain("conclusion=action_required");
    expect(finalizeRun).toContain("Merge Verdict: ERROR");
    expect(finalizeRun).toContain("Merge Verdict: STALE");
    expect(evaluateSteps[finalizeIndex]?.run).not.toContain("check_name=merge-verdict");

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

    const reportSteps = workflow.jobs?.["report-head-failure"]?.steps ?? [];
    for (const step of [...resolveSteps, ...evaluateSteps, ...reportSteps]) {
      if (step.uses && !step.uses.startsWith("./")) {
        expect(step.uses).toMatch(/@[a-f0-9]{40}(?:\s+#.*)?$/i);
      }
    }
  });

  it("rejects a fork head returned by the pull request API", () => {
    const workflow = parse(readFileSync(reusableWorkflowPath, "utf8")) as ReusableWorkflow;
    const resolveScript = workflow.jobs?.["resolve-head"]?.steps?.find(
      (step) => step.id === "head",
    )?.run;
    expect(resolveScript).toContain("head.repo.full_name");
    expect(resolveScript).toContain('sha=""');
    if (resolveScript === undefined) {
      return;
    }

    const tempDir = mkdtempSync(join(tmpdir(), "merge-verdict-reusable-head-"));
    try {
      const binDir = join(tempDir, "bin");
      mkdirSync(binDir);
      const fixturesDir = fileURLToPath(new URL("../fixtures/resolve-head/", import.meta.url));
      const ghStub = join(binDir, "gh");
      const sleepStub = join(binDir, "sleep");
      copyFileSync(join(fixturesDir, "gh-stub.sh"), ghStub);
      copyFileSync(join(fixturesDir, "sleep-stub.sh"), sleepStub);
      chmodSync(ghStub, 0o755);
      chmodSync(sleepStub, 0o755);

      const validSha = "0123456789abcdef0123456789abcdef01234567";
      const run = (stdout: string) => {
        const caseDir = mkdtempSync(join(tempDir, "case-"));
        const outputPath = join(caseDir, "output.txt");
        const ghLogPath = join(caseDir, "gh.log");
        const result = spawnSync("bash", ["-euo", "pipefail", "-c", resolveScript], {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            GITHUB_OUTPUT: outputPath,
            GITHUB_REPOSITORY: "gordonpn/merge-verdict",
            GITHUB_EVENT_NAME: "workflow_call",
            PR_NUMBER: "321",
            STUB_GH_EXIT: "0",
            STUB_GH_STDOUT: stdout,
            STUB_GH_LOG: ghLogPath,
          },
        });
        return { result, outputPath, ghLogPath };
      };

      const fork = run(`${validSha}\tother/repo`);
      expect(fork.result.status).toBe(1);
      expect(fork.result.stdout).toContain("::error::Fork pull requests are not evaluated.");
      expect(readFileSync(fork.outputPath, "utf8")).toBe(
        "error=Fork pull requests are not evaluated.\n",
      );
      expect(readFileSync(fork.ghLogPath, "utf8")).toContain("head.repo.full_name");

      const baseSha = "fedcba9876543210fedcba9876543210fedcba98";
      const sameRepo = run(`${validSha}\tgordonpn/merge-verdict\t${baseSha}`);
      expect(sameRepo.result.status).toBe(0);
      expect(readFileSync(sameRepo.outputPath, "utf8")).toBe(
        `sha=${validSha}\nbase_sha=${baseSha}\n`,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("checks the existing check run status unconditionally before patching unhandled failures", () => {
    const workflow = parse(readFileSync(reusableWorkflowPath, "utf8")) as ReusableWorkflow;
    const finalizeScript = workflow.jobs?.evaluate?.steps?.find(
      (step) => step.name === "Finalize merge-verdict check on unhandled failure",
    )?.run;
    expect(finalizeScript).toBeDefined();
    if (finalizeScript === undefined) {
      return;
    }

    const tempDir = mkdtempSync(join(tmpdir(), "merge-verdict-reusable-finalize-"));
    try {
      const binDir = join(tempDir, "bin");
      mkdirSync(binDir);
      const fixturesDir = fileURLToPath(new URL("../fixtures/resolve-head/", import.meta.url));
      const ghStub = join(binDir, "gh");
      copyFileSync(join(fixturesDir, "gh-stub.sh"), ghStub);
      chmodSync(ghStub, 0o755);
      const validSha = "0123456789abcdef0123456789abcdef01234567";
      const run = (latestStatus: string, verdict = "") => {
        const caseDir = mkdtempSync(join(tempDir, "case-"));
        const ghLogPath = join(caseDir, "gh.log");
        writeFileSync(ghLogPath, "");
        const result = spawnSync("bash", ["-euo", "pipefail", "-c", finalizeScript], {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            GITHUB_REPOSITORY: "gordonpn/merge-verdict",
            GH_TOKEN: "test-token",
            HEAD_SHA: validSha,
            CHECK_ID: "12345",
            VERDICT: verdict,
            STUB_GH_EXIT: "0",
            STUB_GH_STDOUT: latestStatus,
            STUB_GH_LOG: ghLogPath,
          },
        });
        return { result, ghLog: readFileSync(ghLogPath, "utf8") };
      };

      const alreadyCompleted = run("completed");
      expect(alreadyCompleted.result.status).toBe(0);
      expect(alreadyCompleted.ghLog).toContain("check-runs/12345");
      expect(alreadyCompleted.ghLog).not.toContain("--method PATCH");

      const stillInProgress = run("in_progress");
      expect(stillInProgress.result.status).toBe(0);
      expect(stillInProgress.ghLog).toContain("--method PATCH");
      expect(stillInProgress.ghLog).toContain("status=completed");
      expect(stillInProgress.ghLog).toContain("conclusion=failure");
      expect(stillInProgress.ghLog).toContain("output[title]=Merge Verdict: ERROR");

      const staleOpen = run("in_progress", "STALE");
      expect(staleOpen.result.status).toBe(0);
      expect(staleOpen.ghLog).toContain("conclusion=action_required");
      expect(staleOpen.ghLog).toContain("output[title]=Merge Verdict: STALE");
      expect(staleOpen.ghLog).not.toContain("conclusion=failure");

      const staleDone = run("completed\tMerge Verdict: STALE", "STALE");
      expect(staleDone.result.status).toBe(0);
      expect(staleDone.ghLog).not.toContain("--method PATCH");

      const pendingOpen = run("in_progress\tMerge Verdict: PENDING", "PENDING");
      expect(pendingOpen.result.status).toBe(0);
      expect(pendingOpen.ghLog).not.toContain("--method PATCH");

      const failBeforePatch = run("in_progress", "FAIL");
      expect(failBeforePatch.result.status).toBe(0);
      expect(failBeforePatch.ghLog).toContain("conclusion=failure");
      expect(failBeforePatch.ghLog).toContain("--method PATCH");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("publishes a failure check when resolve-head fails after a trusted sha", () => {
    const workflow = parse(readFileSync(reusableWorkflowPath, "utf8")) as ReusableWorkflow;
    const report = workflow.jobs?.["report-head-failure"];
    const reportScript = report?.steps?.[0]?.run;
    expect(report?.needs).toBe("resolve-head");
    expect(report?.if).toBe(
      ["$", "{{ failure() && needs.resolve-head.outputs.sha != '' }}"].join(""),
    );
    expect(report?.permissions).toEqual({ checks: "write" });
    expect(report?.concurrency).toEqual(workflow.jobs?.evaluate?.concurrency);
    expect(report?.steps?.[0]?.env?.CHECK_NAME).toBe(
      ["$", "{{ needs.resolve-head.outputs.check_name }}"].join(""),
    );
    expect(reportScript).toContain("conclusion=failure");
    expect(reportScript).toContain("env.CHECK_NAME");
    expect(reportScript).not.toContain(["$", "{CHECK_NAME}"].join(""));
    expect(reportScript).toContain(
      "Refusing to publish a merge-verdict check without a resolved head SHA.",
    );
    if (reportScript === undefined) {
      return;
    }

    const tempDir = mkdtempSync(join(tmpdir(), "merge-verdict-reusable-failure-"));
    try {
      const binDir = join(tempDir, "bin");
      mkdirSync(binDir);
      const fixturesDir = fileURLToPath(new URL("../fixtures/resolve-head/", import.meta.url));
      const ghStub = join(binDir, "gh");
      copyFileSync(join(fixturesDir, "gh-stub.sh"), ghStub);
      chmodSync(ghStub, 0o755);
      const validSha = "0123456789abcdef0123456789abcdef01234567";
      const run = (headSha: string, checkName = "merge-verdict", stdout = "") => {
        const caseDir = mkdtempSync(join(tempDir, "case-"));
        const ghLogPath = join(caseDir, "gh.log");
        writeFileSync(ghLogPath, "");
        const result = spawnSync("bash", ["-euo", "pipefail", "-c", reportScript], {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            GITHUB_REPOSITORY: "gordonpn/merge-verdict",
            GH_TOKEN: "test-token",
            HEAD_SHA: headSha,
            CHECK_NAME: checkName,
            STUB_GH_EXIT: "0",
            STUB_GH_STDOUT: stdout,
            STUB_GH_LOG: ghLogPath,
          },
        });
        return { result, ghLogPath };
      };

      const unavailable = run(validSha, "");
      expect(unavailable.result.status).toBe(0);
      expect(unavailable.result.stdout).toContain("Policy check name is unavailable.");
      expect(readFileSync(unavailable.ghLogPath, "utf8")).toBe("");

      const rejected = run("not-a-sha");
      expect(rejected.result.status).toBe(1);
      expect(rejected.result.stdout).toContain("Refusing to publish");
      expect(readFileSync(rejected.ghLogPath, "utf8")).toBe("");

      const invalidName = run(validSha, "merge\nverdict");
      expect(invalidName.result.status).toBe(1);
      expect(invalidName.result.stdout).toContain("Invalid merge-verdict check name.");
      expect(readFileSync(invalidName.ghLogPath, "utf8")).toBe("");

      const literalName = run(validSha, "Merge Verdict (required);echo injected");
      expect(literalName.result.status).toBe(0);
      expect(literalName.result.stdout).not.toContain("injected");
      expect(readFileSync(literalName.ghLogPath, "utf8")).toContain(
        "name=Merge Verdict (required);echo injected",
      );

      const spacedName = run(validSha, "policy gate");
      expect(spacedName.result.status).toBe(0);
      expect(readFileSync(spacedName.ghLogPath, "utf8")).toContain("name=policy gate");

      const slashedName = run(validSha, "runner / test");
      expect(slashedName.result.status).toBe(0);
      expect(readFileSync(slashedName.ghLogPath, "utf8")).toContain("name=runner / test");

      const published = run(validSha);
      expect(published.result.status).toBe(0);
      const ghLog = readFileSync(published.ghLogPath, "utf8");
      expect(ghLog).toContain("conclusion=failure");
      expect(ghLog).toContain(`head_sha=${validSha}`);
      expect(ghLog).toContain("name=merge-verdict");
      expect(ghLog).toContain(`external_id=merge-verdict:${validSha}`);
      expect(ghLog).toContain("--method POST");
      expect(ghLog).toContain("output[title]=Merge Verdict: ERROR");
      expect(ghLog).toContain("output[summary]=");

      const patched = run(validSha, "merge-verdict", "12345");
      expect(patched.result.status).toBe(0);
      const patchLog = readFileSync(patched.ghLogPath, "utf8");
      expect(patchLog).toContain("--method PATCH");
      expect(patchLog).toContain("check-runs/12345");
      expect(patchLog).toContain("conclusion=failure");
      expect(patchLog).not.toContain("--method POST");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("reads approval.requiredCheck from the base revision", () => {
    const workflow = parse(readFileSync(reusableWorkflowPath, "utf8")) as ReusableWorkflow;
    const policyScript = workflow.jobs?.["resolve-head"]?.steps?.find(
      (step) => step.id === "policy-check",
    )?.run;
    expect(policyScript).toBeDefined();
    if (policyScript === undefined) return;

    const tempDir = mkdtempSync(join(tmpdir(), "merge-verdict-policy-check-"));
    try {
      const binDir = join(tempDir, "bin");
      const runtimeScripts = join(tempDir, ".merge-verdict-runtime", "scripts");
      mkdirSync(binDir);
      mkdirSync(runtimeScripts, { recursive: true });
      const fixturesDir = fileURLToPath(new URL("../fixtures/resolve-head/", import.meta.url));
      const ghStub = join(binDir, "gh");
      copyFileSync(join(fixturesDir, "gh-stub.sh"), ghStub);
      chmodSync(ghStub, 0o755);
      const base64Stub = join(binDir, "base64");
      writeFileSync(
        base64Stub,
        "#!/bin/bash\npython3 -c 'import sys,base64; sys.stdout.buffer.write(base64.b64decode(sys.stdin.read()))'\n",
      );
      chmodSync(base64Stub, 0o755);
      copyFileSync(
        fileURLToPath(new URL("../../scripts/read-required-check.mjs", import.meta.url)),
        join(runtimeScripts, "read-required-check.mjs"),
      );
      mkdirSync(join(runtimeScripts, "node_modules"));
      symlinkSync(
        fileURLToPath(new URL("../../node_modules/yaml", import.meta.url)),
        join(runtimeScripts, "node_modules", "yaml"),
      );

      const baseSha = "fedcba9876543210fedcba9876543210fedcba98";
      const headSha = "0123456789abcdef0123456789abcdef01234567";
      const run = (configPath: string, policy: string) => {
        const caseDir = mkdtempSync(join(tempDir, "case-"));
        const outputPath = join(caseDir, "output.txt");
        const ghLogPath = join(caseDir, "gh.log");
        const content = Buffer.from(policy, "utf8").toString("base64");
        const payload = JSON.stringify({ type: "file", encoding: "base64", content });
        const result = spawnSync("bash", ["-euo", "pipefail", "-c", policyScript], {
          encoding: "utf8",
          cwd: tempDir,
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            GITHUB_OUTPUT: outputPath,
            GITHUB_REPOSITORY: "gordonpn/merge-verdict",
            BASE_SHA: baseSha,
            CONFIG_PATH: configPath,
            STUB_GH_EXIT: "0",
            STUB_GH_STDOUT: payload,
            STUB_GH_LOG: ghLogPath,
          },
        });
        return { result, outputPath, ghLogPath };
      };

      const custom = run(".github/merge-verdict.yml", "approval:\n  required_check: policy gate\n");
      expect(custom.result.status).toBe(0);
      expect(readFileSync(custom.outputPath, "utf8")).toBe("check_name=policy gate\n");
      const customLog = readFileSync(custom.ghLogPath, "utf8");
      expect(customLog).toContain(`?ref=${baseSha}`);
      expect(customLog).not.toContain(headSha);

      const omitted = run(".github/merge-verdict.yml", "approval:\n  providers:\n    - none\n");
      expect(omitted.result.status).toBe(0);
      expect(readFileSync(omitted.outputPath, "utf8")).toBe("check_name=merge-verdict\n");

      const customPath = run(
        ".github/policy#name.yml",
        "approval:\n  required_check: policy gate\n",
      );
      expect(customPath.result.status).toBe(0);
      expect(readFileSync(customPath.outputPath, "utf8")).toBe("check_name=policy gate\n");
      expect(readFileSync(customPath.ghLogPath, "utf8")).toContain(
        `contents/.github/policy%23name.yml?ref=${baseSha}`,
      );

      const escaped = run("../secrets.yml", "approval:\n  required_check: policy gate\n");
      expect(escaped.result.status).toBe(1);
      expect(escaped.result.stdout).toContain("config_path must be a normalized");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
