import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";

const directory = resolve(process.argv[2] ?? ".github/workflows");

/** @param {unknown} value @returns {string[]} */
function unpinnedReferences(value) {
  if (Array.isArray(value)) return value.flatMap(unpinnedReferences);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, entry]) => {
    if (key !== "uses") return unpinnedReferences(entry);
    if (typeof entry !== "string") return [String(entry)];
    const pinned =
      entry.startsWith("./") ||
      (/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(entry) && entry.startsWith("docker://")) ||
      (!entry.startsWith("docker://") && /^[^\s@]+@[a-f0-9]{40}$/i.test(entry));
    return pinned ? [] : [entry];
  });
}

const failures = readdirSync(directory)
  .filter((name) => /\.ya?ml$/.test(name))
  .sort()
  .flatMap((name) => {
    /** @type {unknown} */
    const workflow = parse(readFileSync(join(directory, name), "utf8"));
    return unpinnedReferences(workflow).map((reference) => `${name}: unpinned action ${reference}`);
  });

if (failures.length > 0) {
  process.stderr.write(`${failures.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("External workflow action references are immutable.\n");
}
