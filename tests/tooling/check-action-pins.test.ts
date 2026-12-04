import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseDocument } from "yaml";

const checker = resolve("scripts/check-action-pins.mjs");
const directories: string[] = [];

function fixture(name: string): string {
  const directory = mkdtempSync(join(tmpdir(), "action-pins-"));
  directories.push(directory);
  copyFileSync(resolve(`tests/fixtures/action-pins/${name}.yml`), join(directory, "workflow.yml"));
  return directory;
}

function check(directory: string) {
  return spawnSync(process.execPath, [checker, directory], { encoding: "utf8" });
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("workflow action pins", () => {
  it.each([undefined, "", " \t\n", "test-only-dummy-key"])(
    "validates scoped credentials without contacting the provider (%j)",
    (key) => {
      const workflow = parseDocument(readFileSync(".github/workflows/deepseek-review.yml", "utf8"));
      expect(workflow.getIn(["jobs", "review", "env", "DEEPSEEK_API_KEY"])).toBeUndefined();
      expect(workflow.getIn(["jobs", "review", "steps", 1, "env", "DEEPSEEK_API_KEY"])).toMatch(
        /^\$\{\{\s*secrets\.DEEPSEEK_API_KEY\s*\}\}$/,
      );
      const command = workflow.getIn(["jobs", "review", "steps", 1, "run"]);
      if (typeof command !== "string") throw new Error("Credential validation command is missing");
      const directory = fixture("pinned");
      const script = join(directory, "validate.sh");
      writeFileSync(script, command);

      const result = spawnSync("bash", [script], {
        encoding: "utf8",
        env: { ...process.env, DEEPSEEK_API_KEY: key },
      });

      expect(result.status).toBe(key?.trim() ? 0 : 1);
      if (!key?.trim())
        expect(result.stdout).toContain("DEEPSEEK_API_KEY is missing, empty, or whitespace-only");
    },
  );
  it.each(["pinned", "input-uses"])(
    "accepts immutable actions and ordinary input data (%s)",
    (name) => {
      const result = check(fixture(name));

      expect(result.status, result.stderr).toBe(0);
    },
  );

  it.each(["tag", "short-sha", "image-tag", "workflow-tag", "non-string"])(
    "rejects %s action references",
    (name) => {
      const result = check(fixture(name));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("workflow.yml: unpinned action");
    },
  );

  it("keeps every repository workflow action immutable", () => {
    const result = check(resolve(".github/workflows"));

    expect(result.status, result.stderr).toBe(0);
  });
});
