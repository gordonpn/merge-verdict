import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const releaseWorkflowPath = fileURLToPath(
  new URL("../../.github/workflows/release.yml", import.meta.url),
);

interface WorkflowStep {
  readonly id?: string;
  readonly name?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly env?: Record<string, string>;
  readonly with?: Record<string, unknown>;
}

interface ReleaseWorkflow {
  readonly name?: string;
  readonly permissions?: Record<string, string>;
  readonly concurrency?: {
    readonly group?: string;
    readonly "cancel-in-progress"?: boolean;
  };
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
    readonly verify?: {
      readonly permissions?: Record<string, string>;
      readonly outputs?: Record<string, string>;
      readonly steps?: ReadonlyArray<WorkflowStep>;
    };
    readonly publish?: {
      readonly needs?: string | readonly string[];
      readonly if?: string;
      readonly permissions?: Record<string, string>;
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

describe("release workflow", () => {
  it("exposes workflow_dispatch version and dry_run inputs with dry_run defaulting to true", () => {
    const workflow = parse(readFileSync(releaseWorkflowPath, "utf8")) as ReleaseWorkflow;
    const inputs = workflow.on?.workflow_dispatch?.inputs;

    expect(workflow.name).toBe("release");
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(workflow.concurrency).toEqual({
      group: ["release-", "$", "{{ inputs.version }}"].join(""),
      "cancel-in-progress": false,
    });
    expect(inputs?.version).toMatchObject({ required: true, type: "string" });
    expect(inputs?.dry_run).toMatchObject({ required: false, type: "boolean", default: true });
  });

  it("validates semver and default branch in read-only verify job before parent-linked tag publish", () => {
    const workflow = parse(readFileSync(releaseWorkflowPath, "utf8")) as ReleaseWorkflow;
    const verify = workflow.jobs?.verify;
    const publish = workflow.jobs?.publish;
    const verifySteps = verify?.steps ?? [];
    const publishSteps = publish?.steps ?? [];

    expect(verify?.permissions).toEqual({ contents: "read" });
    expect(verify?.outputs?.bundle_sha256).toBe(
      ["$", "{{ steps.stage.outputs.bundle_sha256 }}"].join(""),
    );
    expect(publish?.needs).toBe("verify");
    expect(publish?.permissions).toEqual({ contents: "write" });
    expect(publish?.if).toContain("inputs.dry_run == false");
    expect(publish?.if).toContain(
      "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
    );

    const semverStep = verifySteps.find(
      (step) => step.name === "Validate release version format and default branch ref",
    );
    expect(semverStep?.env?.RELEASE_VERSION).toBe(["$", "{{ inputs.version }}"].join(""));
    expect(semverStep?.run).toBeDefined();

    const script = semverStep?.run ?? "";
    expect(
      runShellScript(script, {
        RELEASE_VERSION: "v0.1.0",
        GITHUB_REF_NAME_VAL: "main",
        DEFAULT_BRANCH: "main",
      }),
    ).toBe(true);
    expect(
      runShellScript(script, {
        RELEASE_VERSION: "0.1.0",
        GITHUB_REF_NAME_VAL: "main",
        DEFAULT_BRANCH: "main",
      }),
    ).toBe(false);
    expect(
      runShellScript(script, {
        RELEASE_VERSION: "v01.0.0",
        GITHUB_REF_NAME_VAL: "main",
        DEFAULT_BRANCH: "main",
      }),
    ).toBe(false);
    expect(
      runShellScript(script, {
        RELEASE_VERSION: "v1.0.0-rc.1",
        GITHUB_REF_NAME_VAL: "main",
        DEFAULT_BRANCH: "main",
      }),
    ).toBe(false);
    expect(
      runShellScript(script, {
        RELEASE_VERSION: "v0.1.0",
        GITHUB_REF_NAME_VAL: "feature/untrusted",
        DEFAULT_BRANCH: "main",
      }),
    ).toBe(false);

    const checkoutIndex = verifySteps.findIndex((step) =>
      step.uses?.startsWith("actions/checkout"),
    );
    const assertIndex = verifySteps.findIndex(
      (step) => step.name === "Assert trusted default branch checkout",
    );
    expect(checkoutIndex).toBeGreaterThan(-1);
    expect(assertIndex).toBe(checkoutIndex + 1);
    expect(verifySteps[assertIndex]?.run).toContain("bash scripts/assert-default-branch.sh");

    const versionAlignStep = verifySteps.find(
      (step) => step.name === "Verify release version matches package and engine versions",
    );
    expect(versionAlignStep?.run).toContain("package.json");
    expect(versionAlignStep?.run).toContain("src/index.ts");

    const buildVerifyStep = verifySteps.find((step) => step.run?.includes("pnpm run test:build"));
    expect(buildVerifyStep?.run).toContain("pnpm run typecheck");
    expect(buildVerifyStep?.run).toContain("pnpm run lint");
    expect(buildVerifyStep?.run).toContain("pnpm test");

    const stageStep = verifySteps.find((step) => step.id === "stage");
    expect(stageStep?.run).toContain("MERGE_VERDICT_DISABLE_AUTORUN=true");
    expect(stageStep?.run).toContain("bundle_sha256=");
    expect(stageStep?.run).toContain("SHA256SUMS.txt");
    expect(stageStep?.run).not.toContain("git init");

    const publishCheckout = publishSteps.find((step) => step.uses?.startsWith("actions/checkout"));
    expect(publishCheckout?.with).toMatchObject({
      ref: ["$", "{{ needs.verify.outputs.source_sha }}"].join(""),
      "fetch-depth": 0,
      "persist-credentials": true,
    });

    const checksumStep = publishSteps.find(
      (step) => step.name === "Verify release checksums and cross-job bundle provenance",
    );
    expect(checksumStep?.env?.EXPECTED_BUNDLE_SHA256).toBe(
      ["$", "{{ needs.verify.outputs.bundle_sha256 }}"].join(""),
    );
    expect(checksumStep?.run).toContain("sha256sum -c SHA256SUMS.txt");

    const publishStep = publishSteps.find(
      (step) => step.name === "Create parent-linked release tag and publish GitHub Release",
    );
    expect(publishStep?.env?.SOURCE_SHA).toBe(
      ["$", "{{ needs.verify.outputs.source_sha }}"].join(""),
    );
    expect(publishStep?.run).toContain("gh release view");
    expect(publishStep?.run).toContain("gh release create");
    expect(publishStep?.run).toContain("--verify-tag");
    expect(publishStep?.run).toContain("sha256sum -c SHA256SUMS.txt");
    expect(publishStep?.run?.match(/sha256sum -c SHA256SUMS\.txt/g)?.length).toBeGreaterThanOrEqual(
      2,
    );
    expect(publishStep?.run).toContain("release: publish ");
    expect(publishStep?.run).toContain("rev-list --count");
    expect(publishStep?.run).toContain(
      ["git show ", '"', "$", "{RELEASE_VERSION}:SHA256SUMS.txt", '"'].join(""),
    );
    expect(publishStep?.run).toContain(
      ["git show ", '"', "$", "{RELEASE_VERSION}:", "$", "{filename}", '"'].join(""),
    );
    expect(publishStep?.run).toContain(
      ["git push origin ", '"refs/tags/', "$", '{RELEASE_VERSION}"'].join(""),
    );
    expect(publishStep?.run).not.toContain("git init");
    expect(publishStep?.run).not.toContain("http.extraheader");

    for (const step of [...verifySteps, ...publishSteps]) {
      if (step.run) {
        const pushMatches = step.run.match(/git\s+push[^\n]*/g) ?? [];
        for (const pushLine of pushMatches) {
          expect(pushLine).toContain("refs/tags/");
          expect(pushLine).not.toContain("refs/heads/");
          expect(pushLine).not.toMatch(/\b(main|master)\b/);
        }
      }
      if (step.uses && !step.uses.startsWith("./")) {
        expect(step.uses).toMatch(/@[a-f0-9]{40}(?:\s+#.*)?$/i);
      }
    }
  });
});
