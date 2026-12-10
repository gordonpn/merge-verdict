import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const script = resolve("scripts/read-required-check.mjs");

function run(source: string) {
  return spawnSync(process.execPath, [script], { input: source, encoding: "utf8" });
}

describe("read approval.requiredCheck", () => {
  it("prints a custom snake_case name and a custom camelCase name", () => {
    const snake = run("approval:\n  required_check: policy gate\n");
    const camel = run("approval:\n  requiredCheck: runner / test\n");

    expect(snake.status).toBe(0);
    expect(snake.stdout).toBe("policy gate\n");
    expect(camel.status).toBe(0);
    expect(camel.stdout).toBe("runner / test\n");
  });

  it("defaults when the key or approval section is omitted", () => {
    const samples = [
      "",
      "# comment only\n",
      "---\n",
      "required_checks:\n  - test\n",
      "approval:\n    providers:\n      - none\n",
      "approval:\n  required_check:\n",
      'approval:\n  required_check: ""\n',
      'approval:\n  required_check: "   "\n',
      "approval:\n  required_check:   \n",
    ];

    for (const source of samples) {
      const result = run(source);
      expect(result.status, source).toBe(0);
      expect(result.stdout, source).toBe("merge-verdict\n");
    }
  });

  it("trims a quoted name and ignores a nested required_check", () => {
    const trimmed = run('approval:\n  required_check: "  policy gate  " # note\n');
    const nested = run(
      "approval:\n  risk:\n    low:\n      required_check: not-this\n  required_check: custom-name\n",
    );
    const onlyNested = run("approval:\n  risk:\n    low:\n      required_check: not-this\n");

    expect(trimmed.status).toBe(0);
    expect(trimmed.stdout).toBe("policy gate\n");
    expect(nested.status).toBe(0);
    expect(nested.stdout).toBe("custom-name\n");
    expect(onlyNested.status).toBe(0);
    expect(onlyNested.stdout).toBe("merge-verdict\n");
  });

  it("reads the repository policy and a reviewer-group document", () => {
    const policy = readFileSync(".github/merge-verdict.yml", "utf8");
    const grouped = `required_reviewer_groups:
  - name: ai-review-quorum
    min_completed: 1
    reviewers:
      - coderabbitai
      - deepseek-review
approval:
  required_check: custom-gate
  providers:
    - none
`;

    expect(run(policy)).toMatchObject({ status: 0, stdout: "merge-verdict\n" });
    expect(run(grouped)).toMatchObject({ status: 0, stdout: "custom-gate\n" });
  });

  it("reads a JSON policy object", () => {
    const custom = run('{"approval":{"requiredCheck":"policy gate"}}\n');
    const omitted = run('{"required_checks":["runner / test"]}\n');

    expect(custom.status).toBe(0);
    expect(custom.stdout).toBe("policy gate\n");
    expect(omitted.status).toBe(0);
    expect(omitted.stdout).toBe("merge-verdict\n");
    expect(run('{"approval":{"required_check":1}}\n').status).toBe(1);
  });

  it("accepts identical dual keys and rejects conflicts, non-strings, and invalid names", () => {
    const same = run("approval:\n  required_check: custom-gate\n  requiredCheck: custom-gate\n");
    const conflict = run("approval:\n  required_check: one\n  requiredCheck: two\n");
    const number = run("approval:\n  required_check: 1\n");
    const bool = run("approval:\n  required_check: true\n");
    const nil = run("approval:\n  required_check: null\n");
    const injected = run("approval:\n  required_check: merge-verdict;rm\n");
    const colon = run("approval:\n  required_check: policy:gate\n");

    expect(same.status).toBe(0);
    expect(same.stdout).toBe("custom-gate\n");
    expect(conflict.status).toBe(1);
    expect(number.status).toBe(1);
    expect(bool.status).toBe(1);
    expect(nil.status).toBe(1);
    expect(injected.status).toBe(1);
    expect(colon.status).toBe(1);
    expect(injected.stderr).toContain("Invalid merge-verdict check name.");
  });

  it("rejects non-mapping documents and unsupported syntax", () => {
    const cases = [
      "- just-a-list\n",
      "just-a-scalar\n",
      "approval: true\n",
      "approval:\n  required_check: |\n    custom-gate\n",
      "approval:\n\trequired_check: custom-gate\n",
      "approval:\n  required_check: custom-gate\napproval:\n  required_check: other\n",
    ];

    for (const source of cases) {
      expect(run(source).status, source).toBe(1);
    }
  });
});
