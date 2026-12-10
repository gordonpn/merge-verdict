import type { NormalizedFinding } from "../models/finding.js";
import type {
  ReviewerExecutionRecord,
  ReviewerStatus,
  ReviewerVerdict,
} from "../models/reviewer.js";
import type { Severity } from "../models/severity.js";
import type { NormalizerInput, ReviewerNormalizer } from "./types.js";
import { stripMarkdownPunctuation } from "./utils.js";

type RawVerdict = "APPROVE" | "APPROVE WITH MINOR FINDINGS" | "REQUEST CHANGES" | "BLOCK";

const DEEPSEEK_LOGINS = new Set(["github-actions", "github-actions[bot]"]);
const DEEPSEEK_CHECK_NAMES = new Set([
  "runner / deepseek-review",
  "deepseek review",
  "deepseek-review",
]);
const NUMBERED_FINDING_HEADING = /^###[^\S\r\n]+\d+\.[^\S\r\n]+(\S[^\r\n]*)$/;
const MATERIAL_FINDINGS_HEADING = /^ {0,3}#{2,3}[ \t]+Material Findings\b/i;
const FENCE_OPENING = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSING = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HORIZONTAL_RULE = /^ {0,3}(?:[-*_][ \t]*){3,}$/;
const EXPLICIT_SEVERITY_PREFIX =
  /^(?:\[(BLOCKER|CRITICAL|HIGH|MEDIUM|LOW|ADVISORY|INFO)\](?::|[^\S\r\n]+|[-\u2013\u2014])|\*\*(BLOCKER|CRITICAL|HIGH|MEDIUM|LOW|ADVISORY|INFO):?\*\*(?::|[^\S\r\n]*[-\u2013\u2014]|[^\S\r\n]+)|(BLOCKER|CRITICAL|HIGH|MEDIUM|LOW|ADVISORY|INFO)(?::|[^\S\r\n]+[-\u2013\u2014]))/i;
const EXPLICIT_SEVERITY_MAP: Readonly<Record<string, Severity>> = {
  BLOCKER: "BLOCKER",
  CRITICAL: "BLOCKER",
  HIGH: "HIGH",
  MEDIUM: "MEDIUM",
  LOW: "LOW",
  ADVISORY: "ADVISORY",
  INFO: "ADVISORY",
};
const VERDICT_TOKEN_START = /^[*_\x60~]*(?:BLOCK|REQUEST[_ ]CHANGES|APPROVE)(?![A-Za-z0-9])/i;
const VERDICT_HEADING_PREFIX = /^ {0,3}##[ \t]*Verdict\b(.*)$/i;
const BLOCKQUOTE_LINE = /^ {0,3}>/;
const LIST_ITEM_LINE = /^ {0,3}(?:[-+*]|\d+[.)])[ \t]+/;
const BOLD_OR_UNDERSCORE_LABEL = /^(?:\*\*verdict(?::\*\*|\*\*:)|__verdict(?::__|__:))/i;
const QUOTED_ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const EXACT_VERDICTS: Readonly<Record<string, RawVerdict>> = {
  BLOCK: "BLOCK",
  "REQUEST CHANGES": "REQUEST CHANGES",
  "APPROVE WITH MINOR FINDINGS": "APPROVE WITH MINOR FINDINGS",
  APPROVE: "APPROVE",
};
const DISQUALIFYING_PREFIX =
  /(?:\b(?:do not|don't|does not|doesn't|did not|didn't|not|never|cannot|can't|won't|would|wouldn't|could|couldn't|might|may|will|shall|should|shouldn't|if|unless|once|until|consider(?:ing)?|recommend(?:ing|s|ed)?|suggest(?:ing|s|ed)?|avoid(?:ing|s)?)\b|'(?:d|ll)\b)/i;
const TRAILING_CONTRAST =
  /\b(?:but|however|yet|although|though|while|except|unless|if|once|until|provided|assuming|when|nevertheless|nonetheless|regardless|still|that said|even so)\b/i;
const CONTRASTIVE_REBUTTAL =
  /^(?:[-*•]\s+)?(?:but|however|yet|although|though|except|unless|still|nevertheless|nonetheless|regardless|that said|even so|on the other hand|instead|otherwise|conversely)\b/i;
const ONGOING_DEFECT_ASSERTION =
  /\b(?:still\s+(?:drops?|fails?|crashes?|throws?|skips?|misses?|missing|allows?|accepts?|bypasses?|leaks?|exposes?|breaks?|broken|omits?|ignores?|lacks?|returns?|produces?|triggers?|remains?|needs?|requires?|is|are|has|have)\b|remains?\s+(?:open|blocking|unresolved|unfixed|broken|missing|vulnerable|unsafe|unchecked)|(?:is|are)\s+(?:still\s+)?(?:missing|broken|vulnerable|unsafe|unchecked|unhandled|unvalidated|blocking|unresolved|incorrect|wrong)|(?:drops?|skips?|omits?|lacks?|bypasses?|leaks?|exposes?|breaks?|crashes?|throws?|fails?)\b|unhandled\s+(?:error|exception|rejection|case)|missing\s+(?:a\s+|the\s+)?(?:null|bounds?|auth(?:orization)?|permission|validation|guard|check)|must\s+(?:be\s+)?fix(?:ed)?|needs?\s+(?:a\s+)?fix)\b/gi;
const DEFECT_NEGATION_PREFIX =
  /\b(?:not|never|no|without|don't|doesn't|didn't|cannot|can't|won't|prevents?|avoids?|guards?\s+against)\s+(?:\w+\s+)?$/i;
const POST_VERB_NEGATABLE = /^(?:breaks?|drops?|skips?|omits?|bypasses?|leaks?|exposes?|fails?)$/i;
const DEFECT_NEGATION_SUFFIX = /^\s+(?:nothing|none|no\s+[a-z][\w-]*\b)/i;

type VerdictExtraction =
  | { readonly kind: "verdict"; readonly rawVerdict: RawVerdict }
  | { readonly kind: "unrecognized" }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "none" };

function isDeepSeekAuthor(login: string | null): boolean {
  return login !== null && DEEPSEEK_LOGINS.has(login.toLowerCase());
}

function normalizeVerdictText(raw: string): string {
  return stripMarkdownPunctuation(raw.replaceAll("_", " ")).toUpperCase();
}

function parseHeadingVerdictToken(raw: string): RawVerdict | null {
  const clean = normalizeVerdictText(raw);
  if (/^BLOCK\b/.test(clean)) {
    return "BLOCK";
  }
  if (/^REQUEST CHANGES\b/.test(clean)) {
    return "REQUEST CHANGES";
  }
  if (/^APPROVE WITH MINOR FINDINGS\b/.test(clean)) {
    return "APPROVE WITH MINOR FINDINGS";
  }
  if (/^APPROVE\b/.test(clean)) {
    return "APPROVE";
  }
  return null;
}

function parseBoldVerdictLine(line: string): RawVerdict | null {
  // Exclude indented code blocks (4+ spaces or leading tab).
  if (line.startsWith("\t") || line.startsWith("    ")) {
    return null;
  }
  const trimmed = line.trim();
  let rawToken: string | null = null;
  for (const marker of ["**", "__"] as const) {
    if (
      trimmed.startsWith(marker) &&
      trimmed.endsWith(marker) &&
      trimmed.length > marker.length * 2
    ) {
      const inner = trimmed.slice(marker.length, -marker.length);
      if (/^verdict:/i.test(inner)) {
        rawToken = inner.slice("verdict:".length).trim();
        break;
      }
    }
  }
  if (rawToken === null) {
    const labelMatch = BOLD_OR_UNDERSCORE_LABEL.exec(trimmed);
    if (!labelMatch) {
      return null;
    }
    rawToken = trimmed.slice(labelMatch[0].length).trim();
  }
  if (rawToken.length === 0) {
    return null;
  }
  const clean = rawToken.toUpperCase().replaceAll("_", " ");
  return Object.hasOwn(EXACT_VERDICTS, clean) ? (EXACT_VERDICTS[clean] ?? null) : null;
}

function stripBlockquotePrefix(line: string): string | null {
  let pos = 0;
  let sawMarker = false;
  while (pos < line.length) {
    let spaces = 0;
    while (spaces < 3 && pos + spaces < line.length && line[pos + spaces] === " ") {
      spaces += 1;
    }
    if (line[pos + spaces] !== ">") {
      break;
    }
    sawMarker = true;
    pos += spaces + 1;
    if (line[pos] === " " || line[pos] === "\t") {
      pos += 1;
    }
  }
  return sawMarker ? line.slice(pos) : null;
}

function findNextNonBlankLineIndex(lines: readonly string[], startIndex: number): number | null {
  for (let index = startIndex; index < lines.length; index++) {
    if ((lines[index] ?? "").trim().length > 0) {
      return index;
    }
  }
  return null;
}

function resolveHeadingVerdict(
  lines: readonly string[],
  headingIndex: number,
  rest: string,
): {
  readonly verdict: RawVerdict | null;
  readonly qualified: boolean;
  readonly consumedLineIndex: number;
} {
  if (rest.startsWith(":")) {
    const afterColon = rest.slice(1).trim();
    if (afterColon.length > 0) {
      return {
        verdict: afterColon.startsWith("#") ? null : parseHeadingVerdictToken(afterColon),
        qualified: true,
        consumedLineIndex: headingIndex,
      };
    }

    const nextIndex = findNextNonBlankLineIndex(lines, headingIndex + 1);
    if (nextIndex !== null) {
      const nextLine = lines[nextIndex] ?? "";
      const nextTrimmed = nextLine.trim();
      if (
        !nextTrimmed.startsWith("#") &&
        !nextFenceState(nextLine, null) &&
        !BLOCKQUOTE_LINE.test(nextLine) &&
        !LIST_ITEM_LINE.test(nextLine)
      ) {
        return {
          verdict: parseBoldVerdictLine(nextLine) ?? parseHeadingVerdictToken(nextTrimmed),
          qualified: true,
          consumedLineIndex: nextIndex,
        };
      }
    }
    return { verdict: null, qualified: true, consumedLineIndex: headingIndex };
  }

  const inline = rest.trim();
  if (inline.length > 0) {
    if (!VERDICT_TOKEN_START.test(inline)) {
      return { verdict: null, qualified: false, consumedLineIndex: headingIndex };
    }
    return {
      verdict: parseHeadingVerdictToken(inline),
      qualified: true,
      consumedLineIndex: headingIndex,
    };
  }

  const nextIndex = findNextNonBlankLineIndex(lines, headingIndex + 1);
  if (nextIndex !== null) {
    const nextLine = lines[nextIndex] ?? "";
    const nextTrimmed = nextLine.trim();
    if (
      !nextTrimmed.startsWith("#") &&
      !nextFenceState(nextLine, null) &&
      !BLOCKQUOTE_LINE.test(nextLine) &&
      VERDICT_TOKEN_START.test(nextTrimmed)
    ) {
      return {
        verdict: parseHeadingVerdictToken(nextTrimmed),
        qualified: true,
        consumedLineIndex: nextIndex,
      };
    }
  }

  return { verdict: null, qualified: false, consumedLineIndex: headingIndex };
}

function extractVerdict(body: string): VerdictExtraction {
  const lines = body
    .split("\n")
    .map((rawLine) => (rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine));
  const verdicts = new Set<RawVerdict>();
  let hasUnrecognizedHeading = false;
  let fence: FenceState | null = null;
  let inNestedParagraph = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (fence) {
      inNestedParagraph = false;
      fence = nextFenceState(line, fence);
      continue;
    }
    const nextFence = nextFenceState(line, null);
    if (nextFence) {
      inNestedParagraph = false;
      fence = nextFence;
      continue;
    }
    const nestedContent = stripBlockquotePrefix(line) ?? (LIST_ITEM_LINE.test(line) ? line : null);
    if (nestedContent !== null) {
      const nestedTrimmed = nestedContent.trim();
      inNestedParagraph =
        nestedTrimmed.length > 0 &&
        !QUOTED_ATX_HEADING.test(nestedContent) &&
        !HORIZONTAL_RULE.test(nestedContent) &&
        !nextFenceState(nestedContent, null);
      continue;
    }
    if (line.trim().length === 0) {
      inNestedParagraph = false;
      continue;
    }

    const headingMatch = VERDICT_HEADING_PREFIX.exec(line);
    if (headingMatch) {
      inNestedParagraph = false;
      const resolved = resolveHeadingVerdict(lines, i, headingMatch[1] ?? "");
      i = resolved.consumedLineIndex;
      if (resolved.qualified) {
        if (resolved.verdict) {
          verdicts.add(resolved.verdict);
        } else {
          hasUnrecognizedHeading = true;
        }
      }
      continue;
    }

    if (inNestedParagraph) {
      if (HORIZONTAL_RULE.test(line)) {
        inNestedParagraph = false;
      }
      continue;
    }

    const boldVerdict = parseBoldVerdictLine(line);
    if (boldVerdict) {
      verdicts.add(boldVerdict);
    }
  }

  if (verdicts.size > 1) {
    return { kind: "ambiguous" };
  }
  const [singleVerdict] = verdicts;
  if (singleVerdict) {
    return hasUnrecognizedHeading
      ? { kind: "ambiguous" }
      : { kind: "verdict", rawVerdict: singleVerdict };
  }
  return hasUnrecognizedHeading ? { kind: "unrecognized" } : { kind: "none" };
}

interface FenceState {
  char: "`" | "~";
  length: number;
  /** Bullet marker column when this fence belongs to a list item. Null for a top-level fence. */
  ownerIndent: number | null;
  /** List-content column used to bound a bullet-owned fence. Null for a top-level fence. */
  contentColumn: number | null;
}

interface BulletOwner {
  indent: number;
  contentColumn: number;
}

const FENCE_MARKER_OPEN = /^(`{3,}|~{3,})(.*)$/;
const FENCE_MARKER_CLOSE = /^(`{3,}|~{3,})[ \t]*$/;

function measureIndent(line: string): number {
  let indent = 0;
  for (const ch of line) {
    if (ch === " ") {
      indent += 1;
    } else if (ch === "\t") {
      indent += 4 - (indent % 4);
    } else {
      break;
    }
  }
  return indent;
}

function columnWidth(text: string): number {
  let column = 0;
  for (const ch of text) {
    column += ch === "\t" ? 4 - (column % 4) : 1;
  }
  return column;
}

function stripColumns(line: string, columns: number): string {
  let seen = 0;
  let index = 0;
  for (const ch of line) {
    if (seen >= columns || (ch !== " " && ch !== "\t")) {
      break;
    }
    const width = ch === "\t" ? 4 - (seen % 4) : 1;
    seen += width;
    index += ch.length;
  }
  return line.slice(index);
}

function ownedFenceMatch(
  line: string,
  minimumIndent: number,
  maximumIndent: number,
  closing: boolean,
): RegExpExecArray | null {
  const indent = measureIndent(line);
  if (indent < minimumIndent || indent > maximumIndent) {
    return null;
  }
  const rest = stripColumns(line, indent);
  return (closing ? FENCE_MARKER_CLOSE : FENCE_MARKER_OPEN).exec(rest);
}

function fenceFromMarker(
  marker: string,
  info: string,
  owner: BulletOwner | null,
): FenceState | null {
  const char = marker[0] === "`" ? "`" : "~";
  // CommonMark forbids backticks in the info string of a backtick fence.
  if (char === "`" && info.includes("`")) {
    return null;
  }
  return {
    char,
    length: marker.length,
    ownerIndent: owner?.indent ?? null,
    contentColumn: owner?.contentColumn ?? null,
  };
}

function nextFenceState(
  line: string,
  current: FenceState | null,
  owner: BulletOwner | null = null,
): FenceState | null {
  if (current) {
    if (current.contentColumn !== null && current.ownerIndent !== null) {
      const closeMatch = ownedFenceMatch(
        line,
        current.ownerIndent,
        current.contentColumn + 3,
        true,
      );
      const marker = closeMatch?.[1];
      if (marker && marker[0] === current.char && marker.length >= current.length) {
        return null;
      }
      return current;
    }
    const closeMatch = FENCE_CLOSING.exec(line);
    const marker = closeMatch?.[1];
    if (marker && marker[0] === current.char && marker.length >= current.length) {
      return null;
    }
    return current;
  }

  if (owner) {
    const openMatch = ownedFenceMatch(line, owner.contentColumn, owner.contentColumn + 3, false);
    const marker = openMatch?.[1];
    if (!marker) {
      return null;
    }
    return fenceFromMarker(marker, openMatch[2] ?? "", owner);
  }

  const openMatch = FENCE_OPENING.exec(line);
  const marker = openMatch?.[1];
  if (!marker) {
    return null;
  }
  return fenceFromMarker(marker, openMatch[2] ?? "", null);
}

function bulletFenceEnded(line: string, fence: FenceState): boolean {
  if (
    fence.ownerIndent === null ||
    line.trim().length === 0 ||
    measureIndent(line) > fence.ownerIndent
  ) {
    return false;
  }
  const trimmed = line.trim();
  // Dedented code inside an unclosed fence stays in the fence. A sibling bullet or heading leaves the item.
  return (
    parseBulletLine(line) !== null ||
    NUMBERED_FINDING_HEADING.test(trimmed) ||
    /^ {0,3}#{2,3}\s/.test(line)
  );
}

function trimBlankLines(lines: readonly string[]): string[] {
  let start = 0;
  while (start < lines.length && lines[start]?.trim().length === 0) {
    start++;
  }
  let end = lines.length;
  while (end > start && lines[end - 1]?.trim().length === 0) {
    end--;
  }
  return lines.slice(start, end);
}

interface ParsedBullet {
  indent: number;
  contentColumn: number;
  text: string;
}

function parseBulletLine(line: string): ParsedBullet | null {
  const trimmed = line.trim();
  const indent = measureIndent(line);
  const rest = stripColumns(line, indent);
  const marker = /^(?:[-*•]|\d{1,3}\.)[ \t]+/.exec(rest);
  const contentColumn = indent + (marker ? columnWidth(marker[0]) : 0);
  if (trimmed.startsWith("* ") || trimmed.startsWith("- ") || trimmed.startsWith("• ")) {
    return { indent, contentColumn, text: trimmed.slice(2).trim() };
  }
  const dotIndex = trimmed.indexOf(". ");
  if (dotIndex > 0 && dotIndex <= 3 && /^\d+$/.test(trimmed.slice(0, dotIndex))) {
    return { indent, contentColumn, text: trimmed.slice(dotIndex + 2).trim() };
  }
  return null;
}

function extractMaterialFindingsSection(body: string): string | null {
  const lines = body.split("\n");
  const sectionLines: string[] = [];
  let inSection = false;
  let fence: FenceState | null = null;
  let activeBullet: BulletOwner | null = null;
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const trimmed = line.trim();
    if (fence && bulletFenceEnded(line, fence)) {
      fence = null;
    }
    if (fence) {
      fence = nextFenceState(line, fence);
      if (inSection) sectionLines.push(line);
      continue;
    }
    if (!inSection) {
      const heading = MATERIAL_FINDINGS_HEADING.exec(line);
      if (heading) {
        inSection = true;
        activeBullet = null;
        const inlineText = line.slice(heading[0].length).trim();
        if (inlineText.length > 0) sectionLines.push(inlineText);
        continue;
      }
    }
    const indent = measureIndent(line);
    const ownedByBullet = activeBullet !== null && indent > activeBullet.indent;
    if (
      inSection &&
      /^ {0,3}#{2,3}\s/.test(line) &&
      !NUMBERED_FINDING_HEADING.test(trimmed) &&
      !ownedByBullet
    ) {
      break;
    }
    if (trimmed.length === 0) {
      if (inSection) sectionLines.push(line);
      continue;
    }
    if (NUMBERED_FINDING_HEADING.test(trimmed) || HORIZONTAL_RULE.test(line)) {
      activeBullet = null;
      if (inSection) sectionLines.push(line);
      continue;
    }
    const nextFence = nextFenceState(line, null, ownedByBullet ? activeBullet : null);
    if (nextFence) {
      fence = nextFence;
      if (inSection) sectionLines.push(line);
      continue;
    }
    const bullet = parseBulletLine(line);
    if (bullet) {
      if (activeBullet === null || bullet.indent <= activeBullet.indent) {
        activeBullet = { indent: bullet.indent, contentColumn: bullet.contentColumn };
      }
    } else if (activeBullet !== null && indent <= activeBullet.indent) {
      activeBullet = null;
    }
    if (inSection) sectionLines.push(line);
  }
  return inSection ? trimBlankLines(sectionLines).join("\n") : null;
}

function extractExplicitSeverity(findingText: string): Severity | null {
  const match = EXPLICIT_SEVERITY_PREFIX.exec(findingText.trim());
  const rawToken = match?.[1] ?? match?.[2] ?? match?.[3];
  return rawToken ? (EXPLICIT_SEVERITY_MAP[rawToken.toUpperCase()] ?? null) : null;
}

const DEFAULT_SEVERITY_BY_VERDICT: Readonly<Record<RawVerdict, Severity>> = {
  BLOCK: "BLOCKER",
  "REQUEST CHANGES": "HIGH",
  "APPROVE WITH MINOR FINDINGS": "LOW",
  APPROVE: "MEDIUM",
};

function defaultSeverityForVerdict(rawVerdict: RawVerdict): Severity {
  return DEFAULT_SEVERITY_BY_VERDICT[rawVerdict];
}

function stripInlineCodeSpans(line: string): string {
  let out = "";
  let index = 0;
  while (index < line.length) {
    if (line[index] === "\\" && index + 1 < line.length) {
      out += line.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (line[index] !== "`") {
      out += line[index];
      index++;
      continue;
    }
    let runLength = 0;
    while (index + runLength < line.length && line[index + runLength] === "`") {
      runLength++;
    }
    let search = index + runLength;
    let closedAt = -1;
    while (search < line.length) {
      if (line[search] !== "`") {
        search++;
        continue;
      }
      let closeLength = 0;
      while (search + closeLength < line.length && line[search + closeLength] === "`") {
        closeLength++;
      }
      if (closeLength === runLength) {
        closedAt = search + closeLength;
        break;
      }
      search += closeLength;
    }
    if (closedAt !== -1) {
      const spanNewlines = line.slice(index, closedAt).match(/\n/g)?.length ?? 0;
      out += spanNewlines > 0 ? "\n".repeat(spanNewlines) : " ";
      index = closedAt;
    } else {
      out += line.slice(index, index + runLength);
      index += runLength;
    }
  }
  return out;
}

function stripMarkdownFormatting(line: string): string {
  return line.replace(/\*\*|__|~~|\*/g, "").replace(/(^|[^\w])_+|_+([^\w]|$)/g, "$1$2");
}

// Consumed exclusively by matchesStandaloneRetraction, which applies DISQUALIFYING_PREFIX, TRAILING_CONTRAST, and assertsOngoingDefect.
const RETRACTION_PATTERNS: readonly RegExp[] = [
  /\bno confirmed (?:defect|bug|regression)\b(?!\s+(?:in|on|for)\s+the\s+(?!diff\b|pr\b|change\b|patch\b|code\b))/i,
  /(?:^|[.!?;:,\u2014]\s*|[-*•]\s+)(?:(?:actually|there is)\s+)?no defect(?:\s+(?:here|remains|confirmed|found))?(?=[.!?;]|$)/i,
  /\bnot (?:a (?:confirmed )?(?:defect|bug(?!\s+fix\b)|regression\s+(?:here|in this (?:diff|pr|change))(?=[.!?;]|$))|defect-worthy)\b/i,
  /(?:^|[.!?;:,\u2014]\s*|[-*•]\s+)no regression(?:\s+(?:here|introduced|in this (?:diff|pr|change)|was\s+introduced(?:\s+(?:here|by this (?:change|diff|pr)))?))?(?=[.!?;]|$)/i,
  /\b(?:retract|withdraw)(?:ing|ed|n|s)? (?:this|the|my)(?: (?:blocker|critical|high|medium|low))? (?:finding|high|medium|defect|bug|severity|concern|item)\b/i,
  /\b(?:retract|withdraw)(?:ing|ed|s)? this(?:\s+(?:too|as\s+well))?(?=\s*(?:[.!?;:,\u2013\u2014]|-(?=\s)|$))/i,
  /(?:^|[.!?;:\u2013\u2014]\s*|[-*•]\s+)(?:retracted|withdrawn)(?=\s*(?:[.!?;:,\u2013\u2014]|-(?=\s)|$))/i,
  /\bdowngrad(?:e|ed|ing)\b[^.\n]*(?:no confirmed defect|advisory|not a defect|non-blocking|not report(?:ing)? it as material)\b/i,
  /\b(?:this is|place it as an?) advisory\b[^.\n]*\bnot (?:blocker|critical|high|medium)\b/i,
  /\bconfirmed ok(?=[.!?;]|$)/i,
  /\bno issue;\s*(?:documenting|no change)\b/i,
  /(?:^|[.!?;:\u2014]\s*|[-*•]\s+)(?:actually\s+)?no issue\s+(?:here|found)(?=[.!?;]|$)/i,
  /(?:^|[.!?;:\u2014]\s*|[-*•]\s+)(?:re-check:\s*)?no changes? required(?=[.!?;]|$)/i,
  /\bdropping this(?:\s+from)?\s+findings?\b/i,
];

function matchesStandaloneRetraction(prose: string): boolean {
  if (prose.trimEnd().endsWith("?")) {
    return false;
  }
  for (const pattern of RETRACTION_PATTERNS) {
    const globalPattern = new RegExp(
      pattern.source,
      pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
    );
    for (const match of prose.matchAll(globalPattern)) {
      const prefix = prose.slice(0, match.index);
      const clausePrefix = prefix.slice(prefix.lastIndexOf(";") + 1);
      const trailing = prose.slice(match.index + match[0].length);
      if (
        !DISQUALIFYING_PREFIX.test(clausePrefix) &&
        !TRAILING_CONTRAST.test(trailing) &&
        !assertsOngoingDefect(trailing)
      ) {
        return true;
      }
    }
  }
  return false;
}

function assertsOngoingDefect(sentence: string): boolean {
  if (CONTRASTIVE_REBUTTAL.test(sentence)) {
    return true;
  }
  for (const match of sentence.matchAll(ONGOING_DEFECT_ASSERTION)) {
    const prefix = sentence.slice(0, match.index);
    const clausePrefix = prefix.slice(
      Math.max(prefix.lastIndexOf(";"), prefix.lastIndexOf(",")) + 1,
    );
    const suffix = sentence.slice(match.index + match[0].length);
    const postVerbNegated =
      POST_VERB_NEGATABLE.test(match[0]) && DEFECT_NEGATION_SUFFIX.test(suffix);
    if (!DEFECT_NEGATION_PREFIX.test(clausePrefix) && !postVerbNegated) {
      return true;
    }
  }
  return false;
}

function isRetractedFinding(
  entryLines: readonly string[],
  initialOwner: BulletOwner | null = null,
): boolean {
  let fence: FenceState | null = null;
  let activeBullet: BulletOwner | null = initialOwner;
  let inBlockquoteParagraph = false;
  let retracted = false;
  const seedBulletTitle =
    initialOwner !== null &&
    entryLines[0] !== undefined &&
    entryLines[0].trim().length > 0 &&
    !nextFenceState(entryLines[0], null) &&
    stripBlockquotePrefix(entryLines[0]) === null &&
    !HORIZONTAL_RULE.test(entryLines[0]) &&
    !/^ {0,3}#{1,6}(?:[ \t]|$)/.test(entryLines[0]);
  let skipFirstLineInParagraph = seedBulletTitle;
  let paragraphLines: string[] = seedBulletTitle ? [entryLines[0] ?? ""] : [];

  const flushParagraph = (): void => {
    if (paragraphLines.length === 0) {
      return;
    }
    const stripped = stripInlineCodeSpans(paragraphLines.join("\n"));
    let bodyText = stripped;
    if (skipFirstLineInParagraph) {
      const newlineIndex = stripped.indexOf("\n");
      bodyText = newlineIndex === -1 ? "" : stripped.slice(newlineIndex + 1);
      skipFirstLineInParagraph = false;
    }
    const paragraph = stripMarkdownFormatting(bodyText)
      .replace(/\s*\n\s*/g, " ")
      .trim();
    paragraphLines = [];
    if (paragraph.length === 0) {
      return;
    }
    for (const rawSentence of paragraph.split(/(?<=[.!?]+)(?:\s+|$)/)) {
      const sentence = rawSentence.trim();
      if (sentence.length === 0) {
        continue;
      }
      if (matchesStandaloneRetraction(sentence)) {
        retracted = true;
      } else if (retracted && assertsOngoingDefect(sentence)) {
        retracted = false;
      }
    }
  };

  // Start at index 1 so phrases in the finding title never mark an open defect as retracted.
  for (let index = 1; index < entryLines.length; index++) {
    const line = entryLines[index] ?? "";
    if (fence && bulletFenceEnded(line, fence)) {
      fence = null;
    }
    if (fence) {
      fence = nextFenceState(line, fence);
      inBlockquoteParagraph = false;
      continue;
    }

    const indent = measureIndent(line);
    if (activeBullet !== null && indent <= activeBullet.indent) {
      activeBullet = initialOwner !== null && indent > initialOwner.indent ? initialOwner : null;
    }
    const ownedByBullet = activeBullet !== null && indent > activeBullet.indent;
    const nextFence = nextFenceState(line, null, ownedByBullet ? activeBullet : null);
    if (nextFence) {
      flushParagraph();
      fence = nextFence;
      inBlockquoteParagraph = false;
      continue;
    }

    if (line.trim().length === 0 || HORIZONTAL_RULE.test(line)) {
      flushParagraph();
      inBlockquoteParagraph = false;
      continue;
    }

    const bulletIndentFloor =
      activeBullet !== null && indent > activeBullet.indent ? activeBullet.contentColumn : 0;
    const contentLine = stripColumns(line, Math.min(indent, bulletIndentFloor));

    const quoted = stripBlockquotePrefix(contentLine);
    if (quoted !== null) {
      flushParagraph();
      const quotedTrimmed = quoted.trim();
      inBlockquoteParagraph =
        quotedTrimmed.length > 0 &&
        !QUOTED_ATX_HEADING.test(quoted) &&
        !HORIZONTAL_RULE.test(quoted) &&
        !nextFenceState(quoted, null);
      continue;
    }

    const bullet = measureIndent(contentLine) < 4 ? parseBulletLine(line) : null;
    if (inBlockquoteParagraph) {
      if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(contentLine) || bullet !== null) {
        inBlockquoteParagraph = false;
      } else {
        continue;
      }
    }

    // Indented code blocks cannot interrupt an active paragraph per CommonMark.
    if (measureIndent(contentLine) >= 4 && paragraphLines.length === 0) {
      continue;
    }

    if (bullet) {
      flushParagraph();
      if (activeBullet === null || bullet.indent >= activeBullet.indent) {
        activeBullet = { indent: bullet.indent, contentColumn: bullet.contentColumn };
      }
      const bulletFence = nextFenceState(bullet.text, null);
      if (bulletFence) {
        fence = {
          ...bulletFence,
          ownerIndent: bullet.indent,
          contentColumn: bullet.contentColumn,
        };
        continue;
      }
      const bulletQuoted = stripBlockquotePrefix(bullet.text);
      if (bulletQuoted !== null) {
        const quotedTrimmed = bulletQuoted.trim();
        inBlockquoteParagraph =
          quotedTrimmed.length > 0 &&
          !QUOTED_ATX_HEADING.test(bulletQuoted) &&
          !HORIZONTAL_RULE.test(bulletQuoted) &&
          !nextFenceState(bulletQuoted, null);
        continue;
      }
    } else if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(contentLine)) {
      flushParagraph();
      continue;
    }

    paragraphLines.push(contentLine);
  }

  flushParagraph();
  return retracted;
}

function parseMaterialFindings(body: string, rawVerdict: RawVerdict): NormalizedFinding[] {
  const sectionText = extractMaterialFindingsSection(body);
  if (!sectionText) {
    return [];
  }
  const normalizedSection = sectionText.trim().toLowerCase();
  if (normalizedSection === "none." || normalizedSection === "none") {
    return [];
  }

  const lines = sectionText.split("\n");
  const entries: Array<{
    readonly owner: BulletOwner | null;
    readonly lines: [string, ...string[]];
    readonly rawLines: [string, ...string[]];
  }> = [];
  let activeEntry:
    | {
        kind: "subsection" | "bullet";
        indent: number;
        contentColumn: number;
        lines: [string, ...string[]];
        rawLines: [string, ...string[]];
      }
    | undefined;
  let fence: FenceState | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (fence && bulletFenceEnded(line, fence)) {
      fence = null;
    }
    if (fence) {
      fence = nextFenceState(line, fence);
      if (activeEntry) {
        activeEntry.lines.push(line);
        activeEntry.rawLines.push(line);
      }
      continue;
    }
    if (trimmed.length === 0) {
      if (activeEntry) {
        activeEntry.rawLines.push(line);
      }
      continue;
    }

    const heading = trimmed.match(NUMBERED_FINDING_HEADING)?.[1]?.trim();
    if (heading) {
      const entryLines: [string, ...string[]] = [heading];
      const rawLines: [string, ...string[]] = [heading];
      entries.push({ owner: null, lines: entryLines, rawLines });
      activeEntry = {
        kind: "subsection",
        indent: 0,
        contentColumn: 0,
        lines: entryLines,
        rawLines,
      };
      continue;
    }
    if (HORIZONTAL_RULE.test(line)) {
      if (activeEntry?.kind === "bullet") {
        activeEntry = undefined;
      } else if (activeEntry) {
        activeEntry.rawLines.push(line);
      }
      continue;
    }
    const indent = measureIndent(line);
    const bulletOwner =
      activeEntry?.kind === "bullet" && indent > activeEntry.indent
        ? { indent: activeEntry.indent, contentColumn: activeEntry.contentColumn }
        : null;
    const nextFence = nextFenceState(line, null, bulletOwner);
    if (nextFence) {
      fence = nextFence;
      if (activeEntry) {
        activeEntry.lines.push(line);
        activeEntry.rawLines.push(line);
      }
      continue;
    }
    if (activeEntry?.kind === "subsection") {
      activeEntry.lines.push(line);
      activeEntry.rawLines.push(line);
      continue;
    }
    const bullet = parseBulletLine(line);
    if (bullet) {
      if (activeEntry?.kind === "bullet" && bullet.indent > activeEntry.indent) {
        activeEntry.lines.push(line);
        activeEntry.rawLines.push(line);
      } else {
        const entryLines: [string, ...string[]] = [bullet.text];
        const rawLines: [string, ...string[]] = [bullet.text];
        entries.push({
          owner: { indent: bullet.indent, contentColumn: bullet.contentColumn },
          lines: entryLines,
          rawLines,
        });
        activeEntry = {
          kind: "bullet",
          indent: bullet.indent,
          contentColumn: bullet.contentColumn,
          lines: entryLines,
          rawLines,
        };
      }
      continue;
    }
    if (activeEntry?.kind === "bullet") {
      if (indent > activeEntry.indent) {
        activeEntry.lines.push(line);
        activeEntry.rawLines.push(line);
      } else {
        activeEntry = undefined;
      }
    }
  }
  const findings: NormalizedFinding[] = [];
  const defaultSeverity = defaultSeverityForVerdict(rawVerdict);
  const isBlockingVerdict = rawVerdict === "BLOCK" || rawVerdict === "REQUEST CHANGES";
  let index = 1;

  for (const rawEntry of entries) {
    const [heading, ...bodyLines] = rawEntry.lines;
    const entry: [string, ...string[]] = [heading, ...trimBlankLines(bodyLines)];
    const findingText = entry[0];
    if (findingText.toLowerCase() === "none." || findingText.toLowerCase() === "none") {
      continue;
    }

    const severity = extractExplicitSeverity(findingText) ?? defaultSeverity;
    const retracted = isRetractedFinding(rawEntry.rawLines, rawEntry.owner);
    const isBlocking =
      !retracted &&
      isBlockingVerdict &&
      (severity === "BLOCKER" || severity === "HIGH" || severity === "MEDIUM");

    findings.push({
      id: `deepseek_finding_${index++}`,
      reviewerId: "deepseek-review",
      title: findingText.length > 120 ? `${findingText.slice(0, 117)}...` : findingText,
      description: entry.join("\n"),
      severity,
      isBlocking,
      // Keep unretracted findings open under blocking verdicts so policy thresholds and check reports can still inspect LOW/ADVISORY items.
      isResolved: !isBlockingVerdict || retracted,
    });
  }

  return findings;
}

/**
 * Normalizes DeepSeek review verdicts and material findings from workflow review submissions.
 *
 * @param input Pull request collection data.
 * @returns Normalized reviewer execution record for DeepSeek Review.
 */
export function normalizeDeepSeekReviewer(input: NormalizerInput): ReviewerExecutionRecord {
  const { headSha } = input;
  const matchingReviews: Array<{
    readonly commitSha: string | null;
    readonly body: string;
    readonly extraction: Exclude<VerdictExtraction, { readonly kind: "none" }>;
  }> = [];

  for (const review of input.reviews ?? []) {
    if (!isDeepSeekAuthor(review.reviewerLogin) || !review.body) {
      continue;
    }
    const extraction = extractVerdict(review.body);
    if (extraction.kind !== "none") {
      matchingReviews.push({ commitSha: review.commitSha, body: review.body, extraction });
    }
  }

  const headReviews = matchingReviews.filter((review) => review.commitSha === headSha);
  const selected =
    headReviews[headReviews.length - 1] ?? matchingReviews[matchingReviews.length - 1];
  const checkRun = input.checkRuns?.find((c) => DEEPSEEK_CHECK_NAMES.has(c.name.toLowerCase()));
  const checkRunConclusion = checkRun?.conclusion ?? null;

  if (selected && selected.commitSha === headSha) {
    const evaluatedCommitSha = selected.commitSha;

    if (selected.extraction.kind === "ambiguous") {
      return {
        reviewerId: "deepseek-review",
        reviewerName: "DeepSeek Review",
        status: "FAILED",
        evaluatedCommitSha,
        isFresh: true,
        verdict: "NONE",
        findings: parseMaterialFindings(selected.body, "BLOCK"),
        checkRunConclusion,
      };
    }

    if (selected.extraction.kind === "unrecognized") {
      return {
        reviewerId: "deepseek-review",
        reviewerName: "DeepSeek Review",
        status: "COMPLETED",
        evaluatedCommitSha,
        isFresh: true,
        verdict: "COMMENTED",
        findings: [],
        checkRunConclusion,
      };
    }

    const { rawVerdict } = selected.extraction;
    const findings = parseMaterialFindings(selected.body, rawVerdict);
    const verdict: ReviewerVerdict =
      rawVerdict === "APPROVE" || rawVerdict === "APPROVE WITH MINOR FINDINGS"
        ? "APPROVE"
        : "CHANGES_REQUESTED";

    return {
      reviewerId: "deepseek-review",
      reviewerName: "DeepSeek Review",
      status: "COMPLETED",
      evaluatedCommitSha,
      isFresh: true,
      verdict,
      findings,
      checkRunConclusion,
    };
  }

  if (checkRun) {
    const evaluatedCommitSha = checkRun.commitSha;
    const isFresh = evaluatedCommitSha === headSha;
    let status: ReviewerStatus = "PENDING";

    if (!isFresh) {
      status = "STALE";
    } else if (checkRun.status !== "completed") {
      status = "PENDING";
    } else if (
      checkRun.conclusion === "skipped" ||
      checkRun.conclusion === "neutral" ||
      checkRun.conclusion === "success"
    ) {
      status = "SKIPPED";
    } else {
      status = "FAILED";
    }

    return {
      reviewerId: "deepseek-review",
      reviewerName: "DeepSeek Review",
      status,
      evaluatedCommitSha,
      isFresh,
      verdict: "NONE",
      findings: [],
      checkRunConclusion,
    };
  }

  if (selected) {
    return {
      reviewerId: "deepseek-review",
      reviewerName: "DeepSeek Review",
      status: "STALE",
      evaluatedCommitSha: selected.commitSha,
      isFresh: false,
      verdict: "NONE",
      findings: [],
      checkRunConclusion: null,
    };
  }

  return {
    reviewerId: "deepseek-review",
    reviewerName: "DeepSeek Review",
    status: "PENDING",
    evaluatedCommitSha: null,
    isFresh: false,
    verdict: "NONE",
    findings: [],
    checkRunConclusion: null,
  };
}

/**
 * Adapter export for DeepSeek reviewer normalizer.
 */
export const deepSeekNormalizer: ReviewerNormalizer = {
  reviewerId: "deepseek-review",
  reviewerName: "DeepSeek Review",
  normalize: normalizeDeepSeekReviewer,
};
