import { readFileSync } from "node:fs";
import { parse } from "yaml";

const DEFAULT_CHECK_NAME = "merge-verdict";

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function hasControlCharacter(value) {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

let parsed;
try {
  parsed = parse(readFileSync(0, "utf8"));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  fail(`Policy YAML is invalid: ${message}`);
}

if (parsed === null || parsed === undefined) {
  process.stdout.write(`${DEFAULT_CHECK_NAME}\n`);
  process.exit(0);
}
if (!isRecord(parsed)) fail("Configuration root must be an object.");

const approval = parsed.approval;
if (approval === undefined || approval === null) {
  process.stdout.write(`${DEFAULT_CHECK_NAME}\n`);
  process.exit(0);
}
if (!isRecord(approval)) fail("approval must be a mapping.");

const hasSnake = Object.hasOwn(approval, "required_check");
const hasCamel = Object.hasOwn(approval, "requiredCheck");
if (
  hasSnake &&
  hasCamel &&
  JSON.stringify(approval.required_check) !== JSON.stringify(approval.requiredCheck)
) {
  fail(
    'Conflicting configuration keys specified: "required_check" and "requiredCheck" have different values.',
  );
}
if (!hasSnake && !hasCamel) {
  process.stdout.write(`${DEFAULT_CHECK_NAME}\n`);
  process.exit(0);
}

const raw = hasCamel ? approval.requiredCheck : approval.required_check;
if (typeof raw !== "string") fail("approval.requiredCheck must be a string.");
const name = raw.trim();
if (name.length === 0) fail("approval.requiredCheck must not be blank.");
if (hasControlCharacter(name)) fail("Invalid merge-verdict check name.");
process.stdout.write(`${name}\n`);
