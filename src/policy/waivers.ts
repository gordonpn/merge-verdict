import { z } from "zod";
import type { GitHubConversationComment } from "../collector/github-collector.js";
import { canonicalizeCommitSha } from "../models/snapshot.js";

/**
 * Target scopes supported by head-SHA-pinned maintainer waivers.
 */
export type WaiverTargetType = "reviewer" | "finding";

/**
 * GitHub collaborator associations authorized to issue maintainer waivers.
 */
export type WaiverAuthorAssociation = "OWNER" | "MEMBER" | "COLLABORATOR";

/**
 * Validated audit record representing a maintainer waiver for a specific PR head SHA.
 */
export const MaintainerWaiverSchema = z.object({
  targetType: z.enum(["reviewer", "finding"]),
  targetId: z.string().trim().min(1),
  headSha: z.string().regex(/^[a-f0-9]{40}$/i),
  actor: z.string().trim().min(1),
  authorAssociation: z.enum(["OWNER", "MEMBER", "COLLABORATOR"]),
  reason: z.string().trim().min(1),
  commentId: z.number().int().positive(),
  createdAt: z.string().min(1),
});

/**
 * Authorized maintainer waiver parsed from PR conversation comments and pinned to one commit SHA.
 */
export type MaintainerWaiver = z.infer<typeof MaintainerWaiverSchema>;

const HEX_SHA_40 = /^[a-f0-9]{40}$/;

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function nextWhitespaceToken(
  text: string,
  startIndex: number,
): { readonly value: string; readonly endIndex: number } | null {
  let cursor = startIndex;
  while (cursor < text.length && /\s/.test(text.charAt(cursor))) {
    cursor++;
  }
  if (cursor >= text.length) {
    return null;
  }
  let tokenEnd = cursor;
  while (tokenEnd < text.length && !/\s/.test(text.charAt(tokenEnd))) {
    tokenEnd++;
  }
  return { value: text.slice(cursor, tokenEnd), endIndex: tokenEnd };
}

/**
 * Reports whether a finding waiver target uses the qualified `<reviewer-id>/<finding-id>` form.
 * A raw finding ID must not be matched against a qualified target, even when the ID itself contains `/`.
 */
export function isQualifiedFindingTarget(targetId: string): boolean {
  const slashIndex = targetId.indexOf("/");
  return slashIndex > 0 && slashIndex < targetId.length - 1;
}

function normalizeWaiverTargetId(targetType: WaiverTargetType, rawTargetId: string): string {
  if (targetType === "reviewer") {
    return rawTargetId.toLowerCase();
  }
  if (!isQualifiedFindingTarget(rawTargetId)) {
    return rawTargetId;
  }
  const slashIndex = rawTargetId.indexOf("/");
  return `${rawTargetId.slice(0, slashIndex).toLowerCase()}/${rawTargetId.slice(slashIndex + 1)}`;
}

function findFirstUnescapedBacktick(line: string, start: number, end: number): number {
  let backslashes = 0;
  for (let cursor = start; cursor < end; cursor++) {
    const ch = line.charAt(cursor);
    if (ch === "\\") {
      backslashes += 1;
      continue;
    }
    if (ch === "`" && backslashes % 2 === 0) {
      return cursor;
    }
    backslashes = 0;
  }
  return -1;
}

function findClosingBacktickRun(line: string, fromIndex: number, runLength: number): number {
  let cursor = fromIndex;
  while (cursor < line.length) {
    if (line.charAt(cursor) !== "`") {
      cursor += 1;
      continue;
    }
    const candidate = cursor;
    while (cursor < line.length && line.charAt(cursor) === "`") {
      cursor += 1;
    }
    if (cursor - candidate === runLength) {
      return cursor;
    }
  }
  return -1;
}

/**
 * Visible text on a line, and whether an HTML comment remains open after it.
 * An opener inside a single-line matched backtick span is literal; comment contents are raw.
 */
function consumeHtmlComments(line: string): { readonly visible: string; readonly open: boolean } {
  let visible = "";
  let index = 0;
  let openAt = -1;
  const unclosedRunLengths = new Set<number>();

  while (index < line.length) {
    if (openAt < index) openAt = line.indexOf("<!--", index);
    if (openAt === -1) {
      return { visible: visible + line.slice(index), open: false };
    }

    const tickAt = findFirstUnescapedBacktick(line, index, openAt);
    if (tickAt === -1) {
      visible += line.slice(index, openAt);
      const closeAt = line.indexOf("-->", openAt + 4);
      if (closeAt === -1) {
        return { visible, open: true };
      }
      index = closeAt + 3;
      continue;
    }

    let runEnd = tickAt + 1;
    while (runEnd < line.length && line.charAt(runEnd) === "`") {
      runEnd += 1;
    }
    const runLength = runEnd - tickAt;

    const spanEnd = unclosedRunLengths.has(runLength)
      ? -1
      : findClosingBacktickRun(line, runEnd, runLength);
    if (spanEnd !== -1) {
      visible += line.slice(index, spanEnd);
      index = spanEnd;
      continue;
    }

    unclosedRunLengths.add(runLength);
    visible += line.slice(index, runEnd);
    index = runEnd;
  }

  return { visible, open: false };
}

function parseWaiverCommand(line: string): {
  readonly targetType: WaiverTargetType;
  readonly targetId: string;
  readonly headSha: string;
  readonly reason: string;
} | null {
  const command = nextWhitespaceToken(line, 0);
  if (command?.value.toLowerCase() !== "/merge-verdict") {
    return null;
  }
  const action = nextWhitespaceToken(line, command.endIndex);
  if (action?.value.toLowerCase() !== "waive") {
    return null;
  }
  const scope = nextWhitespaceToken(line, action.endIndex);
  const scopeLower = scope?.value.toLowerCase();
  if (!scope || (scopeLower !== "reviewer" && scopeLower !== "finding")) {
    return null;
  }
  const target = nextWhitespaceToken(line, scope.endIndex);
  if (!target) {
    return null;
  }
  const shaKeyword = nextWhitespaceToken(line, target.endIndex);
  if (shaKeyword?.value.toLowerCase() !== "sha") {
    return null;
  }
  const shaToken = nextWhitespaceToken(line, shaKeyword.endIndex);
  if (!shaToken) {
    return null;
  }
  const normalizedSha = canonicalizeCommitSha(shaToken.value);
  if (!HEX_SHA_40.test(normalizedSha)) {
    return null;
  }
  const reasonFlag = nextWhitespaceToken(line, shaToken.endIndex);
  if (reasonFlag?.value.toLowerCase() !== "--reason") {
    return null;
  }
  const reason = line.slice(reasonFlag.endIndex).trim();
  if (reason.length === 0) {
    return null;
  }
  const targetType = scopeLower as WaiverTargetType;
  return {
    targetType,
    targetId: normalizeWaiverTargetId(targetType, target.value),
    headSha: normalizedSha,
    reason,
  };
}

const LIST_MARKER_HEAD = /^ {0,3}(?:[-+*]|\d{1,9}[.)])/;

/**
 * Reads one list marker. One to four spaces after the marker belong to the marker.
 * Five or more spaces, or a tab, start an indented code block one column after the marker.
 */
function readListMarker(rest: string): { consumed: number; indentedCode: boolean } | null {
  const head = LIST_MARKER_HEAD.exec(rest);
  if (!head) return null;
  const whitespace = /^[ \t]+/.exec(rest.slice(head[0].length));
  if (!whitespace) return null;
  const padding = whitespace[0];
  if (padding.length > 4 || padding.includes("\t")) {
    return { consumed: head[0].length + 1, indentedCode: true };
  }
  return { consumed: head[0].length + padding.length, indentedCode: false };
}

/** Column where a list item's content starts, after one or more markers on this line. */
function listContentColumnOf(rawLine: string): number | null {
  let rest = rawLine;
  let column = 0;
  let found = false;
  while (true) {
    const marker = readListMarker(rest);
    if (!marker) break;
    found = true;
    column += marker.consumed;
    if (marker.indentedCode) break;
    rest = rest.slice(marker.consumed);
  }
  return found ? column : null;
}

/** Expands leading spaces and tabs to CommonMark columns. A tab advances to the next multiple of 4. */
function splitLeadingColumns(rawLine: string): { columns: number; rest: string } {
  let columns = 0;
  let index = 0;
  while (index < rawLine.length) {
    const character = rawLine.charAt(index);
    if (character === " ") {
      columns += 1;
    } else if (character === "\t") {
      columns += 4 - (columns % 4);
    } else {
      break;
    }
    index += 1;
  }
  return { columns, rest: rawLine.slice(index) };
}

function detectOpeningFence(
  rawLine: string,
  listContentColumn: number,
): { char: string; length: number; indent: number } | null {
  const isIndentedCodeLine = rawLine.startsWith("    ") || /^ {0,3}\t/.test(rawLine);
  const leading = splitLeadingColumns(rawLine);
  let rest = rawLine;
  let consumed = 0;
  const inListItem = listContentColumn > 0 && leading.columns >= listContentColumn;
  if (inListItem) {
    const pastContent = leading.columns - listContentColumn;
    // Four or more columns past the item content column is an indented code block, not a fence.
    if (pastContent >= 4) return null;
    rest = `${" ".repeat(pastContent)}${leading.rest}`;
    consumed = listContentColumn;
  } else if (isIndentedCodeLine) {
    // A top-level indented code line is not a fence. List items can contain a fence past that column.
    return null;
  }

  while (true) {
    const marker = readListMarker(rest);
    if (!marker) break;
    if (marker.indentedCode) return null;
    consumed += marker.consumed;
    rest = rest.slice(marker.consumed);
  }

  const candidate = rest.trim();
  const fenceChar = candidate.charAt(0);
  if (fenceChar !== "`" && fenceChar !== "~") {
    return null;
  }
  let length = 0;
  while (length < candidate.length && candidate.charAt(length) === fenceChar) {
    length++;
  }
  if (length < 3) {
    return null;
  }
  // CommonMark forbids additional backticks in a backtick fence info string, preventing inline snippets from trapping state.
  if (fenceChar === "`" && candidate.indexOf("`", length) !== -1) {
    return null;
  }
  // Closing fences may sit at most three spaces past the container content column.
  // That column is `consumed`; the opening fence's own extra indent does not widen it.
  return { char: fenceChar, length, indent: consumed };
}

function normalizeAssociation(value: string | null | undefined): WaiverAuthorAssociation | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toUpperCase();
  if (normalized === "OWNER" || normalized === "MEMBER" || normalized === "COLLABORATOR") {
    return normalized;
  }
  return null;
}

const WAIVER_REPOSITORY_PERMISSIONS = new Set(["admin", "maintain", "write"]);

function hasWaiverRepositoryPermission(value: string | null | undefined): boolean {
  if (typeof value !== "string") {
    return false;
  }
  return WAIVER_REPOSITORY_PERMISSIONS.has(value.trim().toLowerCase());
}

/**
 * Verifies that a conversation comment author is a human maintainer who can waive.
 * OWNER, MEMBER, or COLLABORATOR affiliation is not sufficient. The effective
 * repository permission must be write, maintain, or admin. A missing permission denies.
 */
export function isAuthorizedWaiverActor(comment: {
  readonly authorLogin: string | null;
  readonly authorType?: string | null;
  readonly authorAssociation?: string | null;
  readonly authorPermission?: string | null;
}): boolean {
  const login = typeof comment.authorLogin === "string" ? comment.authorLogin.trim() : "";
  if (login.length === 0 || login.toLowerCase().endsWith("[bot]")) {
    return false;
  }
  const authorType = typeof comment.authorType === "string" ? comment.authorType.trim() : "";
  if (authorType.toLowerCase() !== "user") {
    return false;
  }
  return (
    normalizeAssociation(comment.authorAssociation) !== null &&
    hasWaiverRepositoryPermission(comment.authorPermission)
  );
}

function parseTimestampMs(timestamp: string): number {
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isNewerCandidate(
  candidate: { readonly waiver: MaintainerWaiver; readonly lineIndex: number },
  existing: { readonly waiver: MaintainerWaiver; readonly lineIndex: number },
): boolean {
  const candidateTime = parseTimestampMs(candidate.waiver.createdAt);
  const existingTime = parseTimestampMs(existing.waiver.createdAt);
  if (candidateTime !== existingTime) {
    return candidateTime > existingTime;
  }
  if (candidate.waiver.commentId !== existing.waiver.commentId) {
    return candidate.waiver.commentId > existing.waiver.commentId;
  }
  return candidate.lineIndex > existing.lineIndex;
}

/**
 * Reports whether a comment body contains a waiver command the policy parser accepts.
 * Fences, blockquotes, indented code, and HTML comments do not count. Command words are case-insensitive.
 */
export function commentContainsWaiverCommand(body: string): boolean {
  let found = false;
  scanWaiverCommands(body, () => {
    found = true;
    return true;
  });
  return found;
}

function scanWaiverCommands(
  body: string,
  onCommand: (
    command: NonNullable<ReturnType<typeof parseWaiverCommand>>,
    lineIndex: number,
  ) => boolean,
): void {
  let activeFenceChar = "";
  let activeFenceLength = 0;
  let activeFenceIndent = 0;
  // shortcut: list markers themselves still require spaces, upgrade if a tab-indented marker hides a live waiver inside a rendered fence
  let listColumns: number[] = [];
  let inBlockquote = false;
  let inHtmlComment = false;
  const lines = body.split(/\r\n|\r|\n/);

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    let rawLine = lines[lineIndex] ?? "";
    if (activeFenceLength > 0) {
      const fenceTrimmed = rawLine.trim();
      const fenceLeadingSpaces = /^ */.exec(rawLine)?.[0].length ?? 0;
      const isClosingFence =
        !/^[ \t]*\t/.test(rawLine) &&
        fenceLeadingSpaces <= activeFenceIndent + 3 &&
        fenceTrimmed.length >= activeFenceLength &&
        [...fenceTrimmed].every((character) => character === activeFenceChar);
      if (isClosingFence) {
        activeFenceChar = "";
        activeFenceLength = 0;
        activeFenceIndent = 0;
      }
      continue;
    }
    if (inHtmlComment) {
      const openedOnQuote = rawLine.trim().startsWith(">");
      const closeAt = rawLine.indexOf("-->");
      if (closeAt === -1) continue;
      const consumedRemainder = consumeHtmlComments(rawLine.slice(closeAt + 3));
      inHtmlComment = consumedRemainder.open;
      if (openedOnQuote) {
        inBlockquote = true;
        listColumns = [];
        continue;
      }
      rawLine = consumedRemainder.visible;
    }
    const trimmed = rawLine.trim();
    const isTabIndented = /^ {0,3}\t/.test(rawLine);

    if (trimmed.length === 0) {
      inBlockquote = false;
      continue;
    }

    if (trimmed.startsWith(">")) {
      inBlockquote = true;
      listColumns = [];
      const consumedQuote = consumeHtmlComments(trimmed);
      inHtmlComment = inHtmlComment || consumedQuote.open;
      continue;
    }

    const contentColumn = listContentColumnOf(rawLine);
    const leadingColumns = splitLeadingColumns(rawLine).columns;
    if (contentColumn !== null) {
      while (
        listColumns.length > 0 &&
        leadingColumns < (listColumns[listColumns.length - 1] ?? 0)
      ) {
        listColumns.pop();
      }
      listColumns.push(contentColumn);
    } else {
      while (
        listColumns.length > 0 &&
        leadingColumns < (listColumns[listColumns.length - 1] ?? 0)
      ) {
        listColumns.pop();
      }
    }

    const openingFence = detectOpeningFence(rawLine, listColumns[listColumns.length - 1] ?? 0);
    if (openingFence !== null) {
      inBlockquote = false;
      activeFenceChar = openingFence.char;
      activeFenceLength = openingFence.length;
      activeFenceIndent = openingFence.indent;
      continue;
    }

    // CommonMark treats >=4 leading spaces or leading tabs (outside 0-3 spaces) as indented code blocks, not fences or commands.
    const isIndentedCodeLine = rawLine.startsWith("    ") || isTabIndented;
    if (isIndentedCodeLine) {
      continue;
    }

    if (inBlockquote) {
      continue;
    }

    const consumed = consumeHtmlComments(trimmed);
    inHtmlComment = inHtmlComment || consumed.open;
    const parsedCommand = parseWaiverCommand(consumed.visible.trim());
    if (parsedCommand !== null && onCommand(parsedCommand, lineIndex)) {
      return;
    }
  }
}

/**
 * Extracts authorized maintainer waivers matching the current PR head SHA from conversation comments.
 * Affiliation alone is not enough: the author also needs write, maintain, or admin permission.
 * Commands inside Markdown code blocks, blockquotes, or HTML comment blocks are ignored.
 * Comment markers are scanned in order. An unclosed marker hides the rest of the comment.
 * A command after the closing marker still applies.
 * A fence stays opaque: markers inside it do not open or close a comment.
 * Fence-like lines inside an open comment do not start a fence, so the closer still ends it.
 * A `<!--` inside a single-line backtick span does not open a comment; comment contents are raw.
 * A blockquote line can open a comment, and that comment still hides later commands.
 */
export function parseMaintainerWaivers(
  comments: readonly GitHubConversationComment[],
  headSha: string,
): readonly MaintainerWaiver[] {
  const targetHeadSha = canonicalizeCommitSha(headSha.trim());
  if (!HEX_SHA_40.test(targetHeadSha)) {
    return [];
  }

  const latestByTarget = new Map<
    string,
    { readonly waiver: MaintainerWaiver; readonly lineIndex: number }
  >();

  for (const comment of comments) {
    const association = normalizeAssociation(comment.authorAssociation);
    const actor = comment.authorLogin?.trim() ?? "";
    if (!comment.body || !isAuthorizedWaiverActor(comment) || !association || actor.length === 0) {
      continue;
    }

    scanWaiverCommands(comment.body, (parsedCommand, lineIndex) => {
      if (parsedCommand.headSha !== targetHeadSha) {
        return false;
      }

      const { targetType, targetId, headSha: waivedSha, reason } = parsedCommand;

      const parsed = MaintainerWaiverSchema.safeParse({
        targetType,
        targetId,
        headSha: waivedSha,
        actor,
        authorAssociation: association,
        reason,
        commentId: comment.id,
        createdAt: comment.createdAt,
      });
      if (!parsed.success) {
        return false;
      }

      const key = `${targetType}:${targetId}`;
      const candidate = { waiver: parsed.data, lineIndex };
      const existing = latestByTarget.get(key);
      if (!existing || isNewerCandidate(candidate, existing)) {
        latestByTarget.set(key, candidate);
      }
      return false;
    });
  }

  return [...latestByTarget.values()]
    .map((entry) => entry.waiver)
    .sort((left, right) => {
      const typeOrder = compareCodeUnits(left.targetType, right.targetType);
      return typeOrder !== 0 ? typeOrder : compareCodeUnits(left.targetId, right.targetId);
    });
}
