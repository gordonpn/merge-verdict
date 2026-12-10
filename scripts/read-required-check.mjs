import { readFileSync } from "node:fs";

const DEFAULT_CHECK_NAME = "merge-verdict";
const CHECK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,99}$/;

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/**
 * @param {string} text
 * @returns {{ value: string, rest: string }}
 */
function readQuoted(text) {
  const quote = text[0];
  if (quote !== '"' && quote !== "'") fail("Policy YAML string is not quoted.");
  let value = "";
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index];
    if (quote === "'") {
      if (char === "'") {
        if (text[index + 1] === "'") {
          value += "'";
          index += 1;
          continue;
        }
        return { value, rest: text.slice(index + 1) };
      }
      value += char ?? "";
      continue;
    }
    if (char === "\\") {
      const next = text[index + 1];
      if (next === undefined) fail("Unterminated escape in policy YAML.");
      /** @type {Record<string, string>} */
      const escapes = { "\\": "\\", '"': '"', n: "\n", t: "\t", r: "\r", "/": "/" };
      const decoded = escapes[next];
      if (decoded === undefined) fail("Unsupported escape in policy YAML.");
      value += decoded;
      index += 1;
      continue;
    }
    if (char === '"') return { value, rest: text.slice(index + 1) };
    value += char ?? "";
  }
  fail("Unterminated quote in policy YAML.");
}

/**
 * @param {string} text
 * @returns {{ key: string, valueText: string }}
 */
function splitKeyValue(text) {
  if (text.startsWith('"') || text.startsWith("'")) {
    const quoted = readQuoted(text);
    const after = quoted.rest.trimStart();
    if (!after.startsWith(":")) fail("Policy YAML key is missing a colon.");
    return { key: quoted.value, valueText: after.slice(1) };
  }
  const colon = text.indexOf(":");
  if (colon <= 0) fail("Policy YAML key is missing a colon.");
  const key = text.slice(0, colon).trim();
  if (key === "" || /[#{}[\],&*!|>'"]/.test(key)) fail(`Unsupported policy YAML key "${key}".`);
  return { key, valueText: text.slice(colon + 1) };
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function startsMappingEntry(text) {
  if (text.startsWith('"') || text.startsWith("'")) {
    const quoted = readQuoted(text);
    return quoted.rest.trimStart().startsWith(":");
  }
  return /^[^:#\s][^:#]*:(?:$|\s|#)/.test(text);
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function isUnsupportedValue(text) {
  return /^[|>[\]{}*&!?]/.test(text);
}

/**
 * @param {string} text
 * @returns {string}
 */
function parseScalar(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quoted = readQuoted(trimmed);
    const leftover = quoted.rest.trim();
    if (leftover !== "" && !leftover.startsWith("#")) {
      fail("Trailing junk after a quoted policy scalar.");
    }
    return quoted.value;
  }
  const comment = trimmed.search(/(^|\s)#/);
  const plain = (comment === -1 ? trimmed : trimmed.slice(0, comment)).trim();
  if (plain === "") fail("Empty plain policy scalar.");
  return plain;
}

/**
 * @param {string} raw
 */
function assertCheckNameScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return;
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) return;
  const plain = parseScalar(trimmed);
  if (/^(?:true|false|True|False|TRUE|FALSE|null|Null|NULL|~)$/.test(plain)) {
    fail("approval.requiredCheck must be a string.");
  }
  if (/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(plain)) {
    fail("approval.requiredCheck must be a string.");
  }
}

/**
 * @typedef {{ indent: number, text: string }} PolicyLine
 * @typedef {Map<string, PolicyNode>} PolicyMap
 * @typedef {PolicyNode[]} PolicyList
 * @typedef {string | number | boolean | null | PolicyMap | PolicyList} PolicyNode
 * @typedef {{ value: PolicyNode, next: number }} Parsed
 */

/**
 * @param {readonly PolicyLine[]} lines
 * @param {number} index
 * @param {number} indent
 * @returns {Parsed}
 */
function parseNode(lines, index, indent) {
  const line = lines[index];
  if (!line || line.indent !== indent) fail("Unexpected policy YAML indent.");
  if (line.text.startsWith("-")) return parseSequence(lines, index, indent);
  return parseMapping(lines, index, indent);
}

/**
 * @param {PolicyMap} map
 * @param {string} key
 * @param {string} valueText
 * @param {readonly PolicyLine[]} lines
 * @param {number} index
 * @param {number} keyIndent
 * @returns {number}
 */
function storeValue(map, key, valueText, lines, index, keyIndent) {
  if (map.has(key)) fail(`Duplicate policy key "${key}".`);
  const trimmed = valueText.trim();
  if (trimmed === "" || trimmed.startsWith("#")) {
    const next = lines[index + 1];
    if (next && next.indent > keyIndent) {
      const nested = parseNode(lines, index + 1, next.indent);
      map.set(key, nested.value);
      return nested.next;
    }
    map.set(key, "");
    return index + 1;
  }
  if (isUnsupportedValue(trimmed)) fail(`Unsupported policy YAML value for "${key}".`);
  if (key === "required_check" || key === "requiredCheck") assertCheckNameScalar(trimmed);
  map.set(key, parseScalar(trimmed));
  return index + 1;
}

/**
 * @param {readonly PolicyLine[]} lines
 * @param {number} index
 * @param {number} indent
 * @returns {Parsed}
 */
function parseMapping(lines, index, indent) {
  /** @type {PolicyMap} */
  const map = new Map();
  while (index < lines.length) {
    const line = lines[index];
    if (!line || line.indent !== indent) break;
    if (line.text === "---" || line.text === "..." || line.text.startsWith("-")) break;
    const split = splitKeyValue(line.text);
    index = storeValue(map, split.key, split.valueText, lines, index, indent);
  }
  return { value: map, next: index };
}

/**
 * @param {string} text
 * @returns {string}
 */
function sequenceContent(text) {
  if (text.startsWith("- ")) return text.slice(2);
  if (text === "-") return "";
  fail("Invalid policy YAML sequence item.");
}

/**
 * @param {readonly PolicyLine[]} lines
 * @param {number} index
 * @param {number} indent
 * @returns {Parsed}
 */
function parseSequence(lines, index, indent) {
  /** @type {PolicyList} */
  const items = [];
  while (index < lines.length) {
    const line = lines[index];
    if (!line || line.indent !== indent || !line.text.startsWith("-")) break;
    const content = sequenceContent(line.text).trim();
    if (content === "") {
      const next = lines[index + 1];
      if (!next || next.indent <= indent) fail("Empty sequence item in policy YAML.");
      const nested = parseNode(lines, index + 1, next.indent);
      items.push(nested.value);
      index = nested.next;
      continue;
    }
    if (startsMappingEntry(content)) {
      const split = splitKeyValue(content);
      /** @type {PolicyMap} */
      const map = new Map();
      const keyIndent = indent + 2;
      const afterFirst = storeValue(map, split.key, split.valueText, lines, index, keyIndent);
      const rest = parseMapping(lines, afterFirst, keyIndent);
      if (!(rest.value instanceof Map)) fail("Policy YAML sequence item must be a mapping.");
      for (const [key, value] of rest.value) {
        if (map.has(key)) fail(`Duplicate policy key "${key}".`);
        map.set(key, value);
      }
      items.push(map);
      index = rest.next;
      continue;
    }
    if (isUnsupportedValue(content)) fail("Unsupported policy YAML sequence item.");
    items.push(parseScalar(content));
    index += 1;
  }
  return { value: items, next: index };
}

/**
 * @param {string} text
 * @returns {PolicyLine[]}
 */
function tokenize(text) {
  /** @type {PolicyLine[]} */
  const lines = [];
  const normalized = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  for (const raw of normalized.split("\n")) {
    if (raw.includes("\t")) fail("Policy YAML contains a tab.");
    const indent = raw.match(/^ */)?.[0].length ?? 0;
    const body = raw.slice(indent);
    if (body.length === 0 || body.startsWith("#")) continue;
    lines.push({ indent, text: body });
  }
  return lines;
}

/**
 * @param {unknown} value
 * @returns {PolicyNode}
 */
function jsonNode(value) {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => jsonNode(entry));
  if (value !== null && typeof value === "object") {
    /** @type {PolicyMap} */
    const map = new Map();
    for (const [key, entry] of Object.entries(value)) map.set(key, jsonNode(entry));
    return map;
  }
  return null;
}

/**
 * @param {string} text
 * @returns {PolicyMap}
 */
function parsePolicy(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid JSON policy.";
      fail(message);
    }
    const node = jsonNode(parsed);
    if (!(node instanceof Map)) fail("Policy YAML root must be a mapping.");
    return node;
  }
  const lines = tokenize(text);
  if (lines.length === 0) return new Map();
  let index = 0;
  if (lines[0]?.text === "---") index = 1;
  if (index >= lines.length) return new Map();
  const first = lines[index];
  if (
    first?.indent !== 0 ||
    first?.text.startsWith("-") ||
    first?.text === "..." ||
    first?.text === "---"
  ) {
    fail("Policy YAML root must be a mapping.");
  }
  const parsed = parseMapping(lines, index, 0);
  if (!(parsed.value instanceof Map)) fail("Policy YAML root must be a mapping.");
  if (parsed.next < lines.length && lines[parsed.next]?.text !== "...") {
    fail("Policy YAML has unexpected trailing content.");
  }
  if (parsed.next + 1 < lines.length) fail("Policy YAML has unexpected trailing content.");
  return parsed.value;
}

/**
 * @param {string} value
 * @returns {string}
 */
function normalizeCheckName(value) {
  const trimmed = value.trim();
  if (trimmed === "") return DEFAULT_CHECK_NAME;
  if (!CHECK_NAME_PATTERN.test(trimmed)) fail("Invalid merge-verdict check name.");
  return trimmed;
}

/**
 * @param {PolicyMap} root
 * @returns {string}
 */
function requiredCheckName(root) {
  if (!root.has("approval")) return DEFAULT_CHECK_NAME;
  const approval = root.get("approval");
  if (!(approval instanceof Map)) fail("Policy approval must be a mapping.");
  const snake = approval.get("required_check");
  const camel = approval.get("requiredCheck");
  if (snake !== undefined && typeof snake !== "string") {
    fail("approval.required_check must be a string.");
  }
  if (camel !== undefined && typeof camel !== "string") {
    fail("approval.requiredCheck must be a string.");
  }
  if (typeof snake === "string" && typeof camel === "string" && snake.trim() !== camel.trim()) {
    fail('Conflicting approval keys "required_check" and "requiredCheck".');
  }
  if (typeof snake !== "string" && typeof camel !== "string") return DEFAULT_CHECK_NAME;
  return normalizeCheckName(snake ?? camel ?? "");
}

const name = requiredCheckName(parsePolicy(readFileSync(0, "utf8")));
process.stdout.write(`${name}\n`);
