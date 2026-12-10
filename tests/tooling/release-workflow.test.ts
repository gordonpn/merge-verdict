import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    expect(publishStep?.run).toContain("embedded source");
    expect(publishStep?.run).toContain("checksum lists unexpected file");
    expect(publishStep?.run).toContain("checksum digest");
    expect(publishStep?.run).toContain("does not match the rebuild");
    expect(publishStep?.run).toContain("Unable to look up tag");
    expect(publishStep?.run).toContain("Unable to check GitHub Release");
    expect(publishStep?.run).toContain("release not found");
    expect(publishStep?.run).toContain("+refs/tags/");
    expect(publishStep?.run).not.toContain(["git fetch --no-tags origin ", '"refs/tags/'].join(""));
    const existingTag = publishSteps.find((step) => step.id === "existing-tag");
    expect(existingTag?.run).toContain("Unable to look up tag");
    expect(existingTag?.run).toContain('"$lookup_rc" -ne 2');
    expect(publishStep?.env?.EXPECTED_BUNDLE_SHA256).toBeUndefined();
    expect(publishStep?.run).not.toContain("expected default-branch SHA");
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

  it("republishes the tagged files when the default branch has moved", () => {
    const workflow = parse(readFileSync(releaseWorkflowPath, "utf8")) as ReleaseWorkflow;
    const publishScript = workflow.jobs?.publish?.steps?.find(
      (step) => step.name === "Create parent-linked release tag and publish GitHub Release",
    )?.run;
    expect(publishScript).toBeDefined();
    if (publishScript === undefined) {
      return;
    }

    const version = "v1.2.3";
    const taggedAction = "name: tagged\n";
    const stagedAction = "name: rebuilt\n";
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Release Test",
      GIT_AUTHOR_EMAIL: "release-test@example.com",
      GIT_COMMITTER_NAME: "Release Test",
      GIT_COMMITTER_EMAIL: "release-test@example.com",
    };

    const runGit = (cwd: string, args: readonly string[]): string => {
      const result = spawnSync(
        "git",
        [
          "-c",
          "commit.gpgsign=false",
          "-c",
          "tag.gpgsign=false",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        { cwd, encoding: "utf8", env: gitEnv },
      );
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };

    const checksum = (content: string): string =>
      createHash("sha256").update(content).digest("hex");

    const writeReleaseTree = (
      repo: string,
      files: ReadonlyArray<{ readonly path: string; readonly content: string }>,
      sumsBody: string,
    ): void => {
      for (const file of files) {
        const destination = join(repo, file.path);
        mkdirSync(join(destination, ".."), { recursive: true });
        writeFileSync(destination, file.content);
      }
      writeFileSync(join(repo, "SHA256SUMS.txt"), sumsBody);
    };

    interface Attempt {
      readonly status: number | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly log: string;
      readonly actionBytes: string;
      readonly baseSha: string;
      readonly movedSha: string;
      readonly detectStatus: number | null;
      readonly detectStdout: string;
      readonly detectOutput: string;
    }

    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const detectScript =
      workflow.jobs?.publish?.steps?.find((step) => step.id === "existing-tag")?.run ?? "";
    expect(detectScript).toContain('"$lookup_rc" -ne 2');

    const attempt = (options: {
      readonly parent: "base" | "moved";
      readonly sumsBody: string;
      readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>;
      readonly rebuiltBundle?: string;
      readonly lsRemote?: "ok" | "missing" | "error";
      readonly releaseView?: "missing" | "error";
      readonly divergeLocalTag?: boolean;
    }): Attempt => {
      const tempDir = mkdtempSync(join(tmpdir(), "merge-verdict-release-"));
      try {
        const origin = join(tempDir, "origin.git");
        const seed = join(tempDir, "seed");
        const work = join(tempDir, "work");
        const stageDir = join(tempDir, "stage");
        const binDir = join(tempDir, "bin");
        const runnerTemp = join(tempDir, "runner");
        mkdirSync(binDir);
        mkdirSync(runnerTemp);
        mkdirSync(stageDir);
        const ghStub = join(binDir, "gh");
        const pnpmStub = join(binDir, "pnpm");
        copyFileSync(
          fileURLToPath(new URL("../fixtures/release/gh-stub.sh", import.meta.url)),
          ghStub,
        );
        copyFileSync(
          fileURLToPath(new URL("../fixtures/release/pnpm-stub.sh", import.meta.url)),
          pnpmStub,
        );
        chmodSync(ghStub, 0o755);
        chmodSync(pnpmStub, 0o755);
        const gitStub = join(binDir, "git");
        copyFileSync(
          fileURLToPath(new URL("../fixtures/release/git-stub.sh", import.meta.url)),
          gitStub,
        );
        chmodSync(gitStub, 0o755);
        runGit(tempDir, ["init", "--bare", "-b", "main", origin]);
        runGit(tempDir, ["init", "-b", "main", seed]);
        runGit(seed, ["config", "core.autocrlf", "false"]);
        runGit(seed, ["config", "core.attributesFile", "/dev/null"]);
        runGit(seed, ["remote", "add", "origin", origin]);
        writeFileSync(join(seed, "README.md"), "base\n");
        writeFileSync(join(seed, "action.yml"), taggedAction);
        runGit(seed, ["add", "README.md", "action.yml"]);
        runGit(seed, ["commit", "-m", "base"]);
        const baseSha = runGit(seed, ["rev-parse", "HEAD"]);
        writeFileSync(join(seed, "README.md"), "moved\n");
        runGit(seed, ["commit", "-am", "move default branch"]);
        const movedSha = runGit(seed, ["rev-parse", "HEAD"]);
        const releaseParent = options.parent === "moved" ? movedSha : baseSha;
        runGit(seed, ["checkout", "-b", "release", releaseParent]);
        writeReleaseTree(seed, options.files, options.sumsBody);
        runGit(seed, ["add", "-f", "action.yml", "dist", "SHA256SUMS.txt"]);
        runGit(seed, ["commit", "-m", `release: publish ${version} from ${baseSha}`]);
        runGit(seed, ["tag", "-a", version, "-m", `Merge Verdict ${version}`]);
        runGit(seed, ["checkout", "main"]);
        runGit(seed, ["push", "origin", "main"]);
        runGit(seed, ["push", "origin", `refs/tags/${version}`]);
        runGit(tempDir, ["clone", origin, work]);
        runGit(work, ["config", "core.autocrlf", "false"]);
        runGit(work, ["config", "core.attributesFile", "/dev/null"]);
        if (options.divergeLocalTag === true) {
          runGit(work, ["tag", "-d", version]);
          runGit(work, ["tag", "-a", version, "-m", "local divergence", movedSha]);
        }
        const detectOutputPath = join(tempDir, "detect-output.txt");
        writeFileSync(detectOutputPath, "");
        const detected = spawnSync("bash", ["-euo", "pipefail", "-c", detectScript], {
          cwd: work,
          encoding: "utf8",
          env: {
            ...gitEnv,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            RELEASE_VERSION: version,
            GITHUB_OUTPUT: detectOutputPath,
            STUB_GIT_LS_REMOTE: options.lsRemote ?? "ok",
            STUB_REAL_GIT: realGit,
          },
        });
        const detectOutput = readFileSync(detectOutputPath, "utf8");
        writeReleaseTree(
          stageDir,
          [
            { path: "action.yml", content: stagedAction },
            { path: "dist/action.js", content: "rebuilt\n" },
            { path: "dist/action.js.map", content: "{}\n" },
          ],
          `${checksum(stagedAction)}  action.yml\n`,
        );
        const ghLog = join(tempDir, "gh.log");
        writeFileSync(ghLog, "");
        const result = spawnSync("bash", ["-euo", "pipefail", "-c", publishScript], {
          cwd: work,
          encoding: "utf8",
          env: {
            ...gitEnv,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            GH_TOKEN: "test-token",
            GITHUB_REPOSITORY: "gordonpn/merge-verdict",
            RELEASE_VERSION: version,
            SOURCE_SHA: movedSha,
            DEFAULT_BRANCH: "main",
            STAGE_DIR: stageDir,
            RUNNER_TEMP: runnerTemp,
            STUB_GH_LOG: ghLog,
            STUB_GH_RELEASE_VIEW: options.releaseView ?? "missing",
            STUB_GIT_LS_REMOTE: options.lsRemote ?? "ok",
            STUB_REAL_GIT: realGit,
            STUB_PNPM_BUNDLE: options.rebuiltBundle ?? "tagged\n",
          },
        });
        const log = readFileSync(ghLog, "utf8");
        const publishedPath = log.match(/(\S+\/action\.yml)/)?.[1];
        const actionBytes = publishedPath === undefined ? "" : readFileSync(publishedPath, "utf8");
        return {
          status: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
          log,
          actionBytes,
          baseSha,
          movedSha,
          detectStatus: detected.status,
          detectStdout: detected.stdout,
          detectOutput,
        };
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    };

    const taggedFiles = [
      { path: "action.yml", content: taggedAction },
      { path: "dist/action.js", content: "tagged\n" },
      { path: "dist/action.js.map", content: "{}\n" },
    ];
    const validSums = taggedFiles
      .map((file) => `${checksum(file.content)}  ${file.path}`)
      .join("\n")
      .concat("\n");

    const published = attempt({ parent: "base", files: taggedFiles, sumsBody: validSums });
    expect(published.status, published.stderr + published.stdout).toBe(0);
    expect(published.log).toContain("release create");
    expect(published.log).toContain(published.baseSha);
    expect(published.log).not.toContain(published.movedSha);
    expect(published.log).not.toContain("api-called");
    expect(published.actionBytes).toBe(taggedAction);
    expect(published.detectStatus).toBe(0);
    expect(published.detectOutput).toContain("exists=true");

    const mismatchedParent = attempt({ parent: "moved", files: taggedFiles, sumsBody: validSums });
    expect(mismatchedParent.status).toBe(1);
    expect(mismatchedParent.stdout).toContain("expected embedded source");
    expect(mismatchedParent.log).not.toContain("release create");

    const unexpectedFile = attempt({
      parent: "base",
      files: taggedFiles,
      sumsBody: `${"a".repeat(64)}  ../outside\n${validSums}`,
    });
    expect(unexpectedFile.status).toBe(1);
    expect(unexpectedFile.stdout).toContain("checksum lists unexpected file '../outside'");

    const globLookalike = attempt({
      parent: "base",
      files: taggedFiles,
      sumsBody: `${checksum("name: tagged\n")}  actionXyml\n${validSums}`,
    });
    expect(globLookalike.status).toBe(1);
    expect(globLookalike.stdout).toContain("checksum lists unexpected file 'actionXyml'");

    const invalidDigest = attempt({
      parent: "base",
      files: taggedFiles,
      sumsBody: `${"z".repeat(64)}  action.yml\n${validSums}`,
    });
    expect(invalidDigest.status).toBe(1);
    expect(invalidDigest.stdout).toContain("checksum digest");

    const rebuiltMismatch = attempt({
      parent: "base",
      files: taggedFiles,
      sumsBody: validSums,
      rebuiltBundle: "attacker\n",
    });
    expect(rebuiltMismatch.status).toBe(1);
    expect(rebuiltMismatch.stdout).toContain("does not match the rebuild");
    expect(rebuiltMismatch.log).not.toContain("release create");

    const brokenChecksum = attempt({
      parent: "base",
      files: taggedFiles,
      sumsBody: [
        `${checksum("other\n")}  action.yml`,
        ...taggedFiles
          .filter((file) => file.path !== "action.yml")
          .map((file) => `${checksum(file.content)}  ${file.path}`),
        "",
      ].join("\n"),
    });
    expect(brokenChecksum.status).toBe(1);
    expect(brokenChecksum.stdout + brokenChecksum.stderr).toContain("FAILED");
    expect(brokenChecksum.log).not.toContain("release create");

    const divergedLocalTag = attempt({
      parent: "base",
      files: taggedFiles,
      sumsBody: validSums,
      divergeLocalTag: true,
    });
    expect(divergedLocalTag.status, divergedLocalTag.stderr + divergedLocalTag.stdout).toBe(0);
    expect(divergedLocalTag.log).toContain("release create");
    expect(divergedLocalTag.stdout).not.toContain("local divergence");
    expect(divergedLocalTag.actionBytes).toBe(taggedAction);

    const lookupError = attempt({
      parent: "base",
      files: taggedFiles,
      sumsBody: validSums,
      lsRemote: "error",
    });
    expect(lookupError.status).toBe(1);
    expect(lookupError.stdout).toContain("Unable to look up tag");
    expect(lookupError.detectStatus).toBe(1);
    expect(lookupError.detectStdout).toContain("Unable to look up tag");
    expect(lookupError.log).not.toContain("release create");
    expect(lookupError.log).not.toContain("api-called");

    const lookupMissing = attempt({
      parent: "base",
      files: taggedFiles,
      sumsBody: validSums,
      lsRemote: "missing",
    });
    expect(lookupMissing.status).toBe(1);
    expect(lookupMissing.stdout).toContain("rerun release workflow");
    expect(lookupMissing.stdout).not.toContain("Unable to look up tag");
    expect(lookupMissing.detectStatus).toBe(0);
    expect(lookupMissing.detectOutput).toContain("exists=false");
    expect(lookupMissing.log).toContain("api-called");
    expect(lookupMissing.log).not.toContain("release create");

    const releaseViewError = attempt({
      parent: "base",
      files: taggedFiles,
      sumsBody: validSums,
      releaseView: "error",
    });
    expect(releaseViewError.status).toBe(1);
    expect(releaseViewError.stdout).toContain("Unable to check GitHub Release");
    expect(releaseViewError.log).not.toContain("release create");
    expect(releaseViewError.log).not.toContain("api-called");
  }, 20_000);
});
