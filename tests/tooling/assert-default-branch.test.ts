import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const scriptPath = resolve("scripts/assert-default-branch.sh");
const temporaryDirectories: string[] = [];

function createTempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "assert-default-branch-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("assert-default-branch script", () => {
  it("fails when default branch argument is missing or empty", () => {
    const result = spawnSync("bash", [scriptPath], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Default branch argument is required");
  });

  it("passes when HEAD matches origin/<default_branch>", () => {
    const directory = createTempDir();
    spawnSync("git", ["init", "-b", "main"], { cwd: directory });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: directory });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: directory });
    spawnSync("git", ["commit", "--allow-empty", "-m", "Initial commit"], { cwd: directory });
    spawnSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: directory });

    const result = spawnSync("bash", [scriptPath, "main"], {
      cwd: directory,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
  });

  it("fails when HEAD does not match origin/<default_branch>", () => {
    const directory = createTempDir();
    spawnSync("git", ["init", "-b", "main"], { cwd: directory });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: directory });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: directory });
    spawnSync("git", ["commit", "--allow-empty", "-m", "Initial commit"], { cwd: directory });
    const initialSha = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: directory,
      encoding: "utf8",
    }).stdout.trim();
    spawnSync("git", ["update-ref", "refs/remotes/origin/main", initialSha], { cwd: directory });
    spawnSync("git", ["commit", "--allow-empty", "-m", "Second commit"], { cwd: directory });

    const result = spawnSync("bash", [scriptPath, "main"], {
      cwd: directory,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("does not match origin/main");
  });

  it("passes when HEAD matches both origin/<default_branch> and expected SHA", () => {
    const directory = createTempDir();
    spawnSync("git", ["init", "-b", "main"], { cwd: directory });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: directory });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: directory });
    spawnSync("git", ["commit", "--allow-empty", "-m", "Initial commit"], { cwd: directory });
    const commitSha = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: directory,
      encoding: "utf8",
    }).stdout.trim();
    spawnSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: directory });

    const result = spawnSync("bash", [scriptPath, "main", commitSha], {
      cwd: directory,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
  });

  it("fails when HEAD matches origin/<default_branch> but diverges from expected SHA", () => {
    const directory = createTempDir();
    spawnSync("git", ["init", "-b", "main"], { cwd: directory });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: directory });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: directory });
    spawnSync("git", ["commit", "--allow-empty", "-m", "Initial commit"], { cwd: directory });
    spawnSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: directory });

    const result = spawnSync(
      "bash",
      [scriptPath, "main", "0123456789abcdef0123456789abcdef01234567"],
      {
        cwd: directory,
        encoding: "utf8",
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("does not match expected SHA");
  });

  it("fails when remote origin does not match expected repository", () => {
    const directory = createTempDir();
    spawnSync("git", ["init", "-b", "main"], { cwd: directory });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: directory });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: directory });
    spawnSync("git", ["commit", "--allow-empty", "-m", "Initial commit"], { cwd: directory });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/attacker/merge-verdict.git"], {
      cwd: directory,
    });
    spawnSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: directory });

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("does not match expected repository");
  });

  it("passes when remote origin matches expected repository", () => {
    const directory = createTempDir();
    spawnSync("git", ["init", "-b", "main"], { cwd: directory });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: directory });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: directory });
    spawnSync("git", ["commit", "--allow-empty", "-m", "Initial commit"], { cwd: directory });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/gordonpn/merge-verdict.git"], {
      cwd: directory,
    });
    spawnSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: directory });

    const result = spawnSync("bash", [scriptPath, "main", "gordonpn/merge-verdict"], {
      cwd: directory,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
  });

  it("fails when working directory has untracked or uncommitted changes", () => {
    const directory = createTempDir();
    spawnSync("git", ["init", "-b", "main"], { cwd: directory });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: directory });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: directory });
    spawnSync("git", ["commit", "--allow-empty", "-m", "Initial commit"], { cwd: directory });
    spawnSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: directory });
    spawnSync("touch", ["untracked.txt"], { cwd: directory });

    const result = spawnSync("bash", [scriptPath, "main"], {
      cwd: directory,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("uncommitted or untracked changes");
  });
});
