import {
  execFileSync,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
  spawnSync as spawnSyncProcess,
} from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const scriptPath = resolve("scripts/assert-default-branch.sh");
const temporaryDirectories: string[] = [];
const scriptEnvironment: NodeJS.ProcessEnv = { ...process.env };
delete scriptEnvironment.DEFAULT_BRANCH;
delete scriptEnvironment.EXPECTED_ARG;
delete scriptEnvironment.EXPECTED_REPOSITORY;

function spawnSync(
  command: string,
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string> {
  return spawnSyncProcess(command, args, { env: scriptEnvironment, ...options });
}

function createTempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "assert-default-branch-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function createCleanRepository(origin = "https://github.com/gordonpn/merge-verdict.git"): string {
  const directory = createTempDir();
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.name", "Test"],
    ["config", "user.email", "test@example.com"],
    ["commit", "--allow-empty", "-m", "Initial commit"],
    ["remote", "add", "origin", origin],
    ["update-ref", "refs/remotes/origin/main", "HEAD"],
  ]) {
    execFileSync("git", args, { cwd: directory, stdio: "pipe" });
  }
  return directory;
}

function createTrackedRepository(): string {
  const directory = createCleanRepository();
  writeFileSync(join(directory, "tracked.txt"), "original");
  for (const args of [
    ["add", "tracked.txt"],
    ["commit", "-m", "Add tracked fixture"],
    ["update-ref", "refs/remotes/origin/main", "HEAD"],
  ]) {
    execFileSync("git", args, { cwd: directory, stdio: "pipe" });
  }
  return directory;
}

function createSubmoduleRepository(): string {
  const child = createTrackedRepository();
  const directory = createCleanRepository();
  for (const args of [
    ["-c", "protocol.file.allow=always", "submodule", "add", child, "nested"],
    ["commit", "-am", "Add submodule fixture"],
    ["update-ref", "refs/remotes/origin/main", "HEAD"],
    ["config", "submodule.nested.ignore", "all"],
  ])
    execFileSync("git", args, { cwd: directory, stdio: "pipe" });
  return directory;
}

function createIndexFailureEnvironment(): NodeJS.ProcessEnv {
  const directory = createTempDir();
  const mockGit = join(directory, "git");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  copyFileSync(resolve("tests/fixtures/assert-default-branch/git-index-failure.sh"), mockGit);
  chmodSync(mockGit, 0o755);
  return {
    ...scriptEnvironment,
    ASSERT_TEST_REAL_GIT: realGit,
    PATH: `${directory}:${process.env.PATH ?? ""}`,
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("assert-default-branch script", () => {
  it.each([undefined, "--assume-unchanged", "--skip-worktree"])(
    "inspects the entire repository from a subdirectory with index flag %s",
    (flag) => {
      const directory = createTrackedRepository();
      const nested = join(directory, "nested");
      mkdirSync(nested);
      if (flag) {
        execFileSync("git", ["update-index", flag, "tracked.txt"], { cwd: directory });
        writeFileSync(join(directory, "tracked.txt"), "hidden modification");
      }

      const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
        cwd: nested,
        encoding: "utf8",
      });

      expect(result.status).toBe(flag ? 1 : 0);
      if (flag) expect(result.stdout).toContain("index flags");
    },
  );

  it("rejects an empty default branch before accepting a matching checkout", () => {
    const directory = createCleanRepository();

    const result = spawnSync("bash", [scriptPath], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, DEFAULT_BRANCH: "", EXPECTED_REPOSITORY: "gordonpn/merge-verdict" },
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Default branch argument is required");
  });

  it("requires a trusted expected repository even when refs match", () => {
    const directory = createCleanRepository();

    const result = spawnSync("bash", [scriptPath, "main"], { cwd: directory, encoding: "utf8" });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Expected repository is required");
  });
  it.each([
    "https://github.com/gordonpn/merge-verdict-attacker.git",
    "https://evil.example/github.com/gordonpn/merge-verdict",
    "https://github.com/gordonpn/merge-verdict/extra",
    "https://github.com.evil.example/gordonpn/merge-verdict.git",
  ])("rejects spoofed origin %s", (origin) => {
    const directory = createCleanRepository(origin);

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("does not match expected repository");
  });

  it.each([
    "https://github.com/gordonpn/merge-verdict",
    "https://github.com/gordonpn/merge-verdict.git",
    "git@github.com:gordonpn/merge-verdict",
    "git@github.com:gordonpn/merge-verdict.git",
    "ssh://git@github.com/gordonpn/merge-verdict",
    "ssh://git@github.com/gordonpn/merge-verdict.git",
  ])("accepts complete canonical origin %s", (origin) => {
    const directory = createCleanRepository(origin);

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
  });

  it("rejects untracked files even when display configuration hides them", () => {
    const directory = createCleanRepository();
    execFileSync("git", ["config", "status.showUntrackedFiles", "no"], { cwd: directory });
    writeFileSync(join(directory, "untracked.txt"), "test");

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("uncommitted or untracked changes");
  });

  it.each(["staged", "unstaged"])("rejects %s tracked changes", (state) => {
    const directory = createTrackedRepository();
    writeFileSync(join(directory, "tracked.txt"), "changed");
    if (state === "staged") execFileSync("git", ["add", "tracked.txt"], { cwd: directory });

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("uncommitted or untracked changes");
  });

  it.each(["--assume-unchanged", "--skip-worktree"])(
    "rejects tracked contents hidden by %s",
    (flag) => {
      const directory = createTrackedRepository();
      execFileSync("git", ["update-index", flag, "tracked.txt"], { cwd: directory });
      writeFileSync(join(directory, "tracked.txt"), "hidden modification");

      const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
        cwd: directory,
        encoding: "utf8",
      });

      expect(result.status).toBe(1);
      expect(result.stdout).toContain("index flags");
    },
  );

  it("rejects dirty initialized submodules even when repository configuration hides them", () => {
    const directory = createSubmoduleRepository();
    writeFileSync(join(directory, "nested", "tracked.txt"), "hidden modification");

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("uncommitted or untracked changes");
  });

  it("reports index flag inspection failures", () => {
    const directory = createCleanRepository();
    const env = createIndexFailureEnvironment();

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
      env,
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Could not inspect the index for hidden flags");
  });

  it.each(["abc1234", "invalid-sha", "a".repeat(41)])(
    "rejects malformed explicit expected SHA %s",
    (sha) => {
      const directory = createCleanRepository();

      const result = spawnSync("bash", [scriptPath, "main", sha, "gordonpn/merge-verdict"], {
        cwd: directory,
        encoding: "utf8",
      });

      expect(result.status).toBe(1);
      expect(result.stdout).toContain("Expected SHA must be 40 hex characters");
    },
  );

  it("rejects malformed expected SHA when repository comes from the environment", () => {
    const directory = createCleanRepository();

    const result = spawnSync("bash", [scriptPath, "main", "abc1234"], {
      cwd: directory,
      encoding: "utf8",
      env: { ...scriptEnvironment, EXPECTED_REPOSITORY: "gordonpn/merge-verdict" },
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Expected SHA must be 40 hex characters");
  });

  it("passes with repository-only environment defaults", () => {
    const directory = createCleanRepository();

    const result = spawnSync("bash", [scriptPath], {
      cwd: directory,
      encoding: "utf8",
      env: {
        ...scriptEnvironment,
        DEFAULT_BRANCH: "main",
        EXPECTED_REPOSITORY: "gordonpn/merge-verdict",
      },
    });

    expect(result.status).toBe(0);
  });

  it("rejects malformed repository identity", () => {
    const directory = createCleanRepository();

    const result = spawnSync("bash", [scriptPath, "main", "", "invalid"], {
      cwd: directory,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("owner/repository slug");
  });

  it("rejects ref expressions instead of branch names", () => {
    const directory = createCleanRepository();

    const result = spawnSync("bash", [scriptPath, "main~0"], { cwd: directory, encoding: "utf8" });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("valid branch name");
  });

  it("reports a missing remote-tracking branch", () => {
    const directory = createCleanRepository();
    execFileSync("git", ["update-ref", "-d", "refs/remotes/origin/main"], { cwd: directory });

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Could not resolve origin/main");
  });

  it("reports a missing origin remote without exposing URL details", () => {
    const directory = createCleanRepository();
    execFileSync("git", ["remote", "remove", "origin"], { cwd: directory });

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Could not read the origin remote URL");
  });

  it("reports an unborn HEAD", () => {
    const directory = createTempDir();
    execFileSync("git", ["init", "-b", "main"], { cwd: directory, stdio: "pipe" });
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://github.com/gordonpn/merge-verdict.git"],
      { cwd: directory },
    );

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Could not resolve HEAD to a commit");
  });

  it("fails when Git cannot inspect a non-repository directory", () => {
    const directory = createTempDir();

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Could not read the origin remote URL");
  });

  it("reports failed Git status inspection instead of accepting a clean checkout", () => {
    const directory = createCleanRepository();

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
      env: { ...scriptEnvironment, GIT_INDEX_FILE: directory },
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Could not inspect working directory");
  });
  it("fails when default branch argument is missing or empty", () => {
    const result = spawnSync("bash", [scriptPath], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Default branch argument is required");
  });

  it("passes when HEAD matches origin/<default_branch>", () => {
    const directory = createCleanRepository();

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
  });

  it("fails when HEAD does not match origin/<default_branch>", () => {
    const directory = createCleanRepository();
    execFileSync("git", ["commit", "--allow-empty", "-m", "Second commit"], { cwd: directory });

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("does not match origin/main");
  });

  it("passes when HEAD matches both origin/<default_branch> and expected SHA", () => {
    const directory = createCleanRepository();
    const commitSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: directory,
      encoding: "utf8",
    }).trim();

    const result = spawnSync("bash", [scriptPath, "main", commitSha, "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
  });

  it("fails when HEAD matches origin/<default_branch> but diverges from expected SHA", () => {
    const directory = createCleanRepository();

    const result = spawnSync(
      "bash",
      [scriptPath, "main", "0123456789abcdef0123456789abcdef01234567", "gordonpn/merge-verdict"],
      {
        cwd: directory,
        encoding: "utf8",
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("does not match expected SHA");
  });

  it("fails when remote origin does not match expected repository", () => {
    const directory = createCleanRepository("https://github.com/attacker/merge-verdict.git");

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("does not match expected repository");
  });

  it("passes when remote origin matches expected repository", () => {
    const directory = createCleanRepository();

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
  });

  it("fails when working directory has untracked or uncommitted changes", () => {
    const directory = createCleanRepository();
    writeFileSync(join(directory, "untracked.txt"), "");

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("uncommitted or untracked changes");
  });
});
