import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const releaseWorkflowPath = fileURLToPath(
  new URL("../../.github/workflows/release.yml", import.meta.url),
);

interface ReleaseWorkflow {
  readonly name?: string;
  readonly permissions?: Record<string, string>;
  readonly on?: {
    readonly workflow_dispatch?: {
      readonly inputs?: Record<
        string,
        {
          readonly required?: boolean;
          readonly type?: string;
          readonly default?: boolean | string;
        }
      >;
    };
  };
  readonly jobs?: {
    readonly release?: {
      readonly permissions?: Record<string, string>;
      readonly steps?: ReadonlyArray<{
        readonly id?: string;
        readonly name?: string;
        readonly if?: string;
        readonly uses?: string;
        readonly run?: string;
        readonly env?: Record<string, string>;
        readonly with?: Record<string, unknown>;
      }>;
    };
  };
}

describe("release workflow", () => {
  it("exposes workflow_dispatch version and dry_run inputs with dry_run defaulting to true", () => {
    const workflow = parse(readFileSync(releaseWorkflowPath, "utf8")) as ReleaseWorkflow;
    const inputs = workflow.on?.workflow_dispatch?.inputs;

    expect(workflow.name).toBe("release");
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(inputs?.version).toMatchObject({ required: true, type: "string" });
    expect(inputs?.dry_run).toMatchObject({ required: false, type: "boolean", default: true });
  });

  it("validates semver via env, verifies default branch and bundle smoke, and pins all external actions", () => {
    const workflow = parse(readFileSync(releaseWorkflowPath, "utf8")) as ReleaseWorkflow;
    const job = workflow.jobs?.release;
    const steps = job?.steps ?? [];

    expect(job?.permissions).toEqual({ contents: "write" });

    const semverStep = steps.find((step) => step.name === "Validate release version format");
    expect(semverStep?.env?.RELEASE_VERSION).toBe(["$", "{{ inputs.version }}"].join(""));
    expect(semverStep?.run).toContain("^v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$");

    const checkoutIndex = steps.findIndex((step) => step.uses?.startsWith("actions/checkout"));
    const assertIndex = steps.findIndex(
      (step) => step.name === "Assert trusted default branch checkout",
    );
    expect(checkoutIndex).toBeGreaterThan(-1);
    expect(assertIndex).toBe(checkoutIndex + 1);
    expect(steps[assertIndex]?.run).toContain("bash scripts/assert-default-branch.sh");

    const buildVerifyStep = steps.find((step) => step.run?.includes("pnpm run test:build"));
    expect(buildVerifyStep?.run).toContain("pnpm run typecheck");
    expect(buildVerifyStep?.run).toContain("pnpm run lint");
    expect(buildVerifyStep?.run).toContain("pnpm test");

    const stageStep = steps.find((step) => step.id === "stage");
    expect(stageStep?.run).toContain("MERGE_VERDICT_DISABLE_AUTORUN=true");
    expect(stageStep?.run).toContain("action.yml");
    expect(stageStep?.run).toContain("dist/action.js");
    expect(stageStep?.run).toContain("SHA256SUMS.txt");

    const publishStep = steps.find((step) => step.name === "Tag and publish GitHub Release");
    expect(publishStep?.if).toBe(["$", "{{ inputs.dry_run != true }}"].join(""));
    expect(publishStep?.run).toContain("gh release create");
    expect(publishStep?.run).toContain("--verify-tag");
    expect(publishStep?.run).not.toContain("git push origin main");

    for (const step of steps) {
      if (step.uses && !step.uses.startsWith("./")) {
        expect(step.uses).toMatch(/@[a-f0-9]{40}(?:\s+#.*)?$/i);
      }
    }
  });
});
