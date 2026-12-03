import { z } from "zod";
import type { GitHubCheckRun } from "../collector/github-collector.js";
import type { RateLimitWindow } from "../models/reviewer.js";

const IsoDatetimeSchema = z.string().datetime();
const LONG_WINDOW_RATE_LIMIT_PATTERNS = [
  /\binsufficient remaining quota\b/i,
  /\bcodex\s+usage limits?\b/i,
  /\bfor the last \d+ days?\b/i,
  /\b(?:daily|weekly|monthly|billing)\s+(?:review\s+)?(?:limit|quota|budget|cycle|period)\b/i,
  /\b(?:in|for|after|wait)\s+(?:about\s+)?(?:[2-9]|\d{2,})(?:\.\d+)?\s+hours?\b/i,
  /\b(?:in|for|after|wait)\s+(?:about\s+)?(?:[1-9]\d*(?:\.\d+)?|0\.[1-9]\d*)\s+(?:days?|weeks?|months?)\b/i,
  /\bfree limit to reset\b/i,
];

function secondsForRateLimitUnit(unit: string): number {
  if (unit.startsWith("month")) return 2_592_000;
  if (unit.startsWith("week")) return 604_800;
  if (unit.startsWith("day")) return 86_400;
  if (unit.startsWith("hour")) return 3_600;
  if (unit.startsWith("second")) return 1;
  return 60;
}

/** Classifies rate-limit text as a short burst cooldown or a multi-hour/multi-day quota lockout. */
export function classifyRateLimitWindow(text: string): RateLimitWindow {
  const retry = text.match(
    /\b(?:(?:retry|try again|resets?|request another review)\s+(?:in|after|for)|wait(?:\s+(?:in|after|for))?)\s+(?:about\s+)?(\d+(?:\.\d+)?)\s+(seconds?|minutes?|hours?|days?|weeks?|months?)\b/i,
  );
  if (retry) {
    const amount = Number(retry[1]);
    const unit = retry[2]?.toLowerCase() ?? "minute";
    return amount * secondsForRateLimitUnit(unit) >= 7_200 ? "long_window" : "burst";
  }
  return LONG_WINDOW_RATE_LIMIT_PATTERNS.some((pattern) =>
    new RegExp(pattern.source, pattern.flags).test(text),
  )
    ? "long_window"
    : "burst";
}

/**
 * Strips leading and trailing Markdown formatting punctuation and whitespace from a string.
 *
 * @param str Input line text.
 * @returns Cleaned string without leading or trailing markdown formatting characters.
 */
export function stripMarkdownPunctuation(str: string): string {
  let start = 0;
  let end = str.length;
  const punctuation = new Set(["_", "*", "~", "`", "#", ">", "-", " ", "\t", "\r", "\n"]);
  while (start < end) {
    const char = str[start];
    if (char && punctuation.has(char)) {
      start++;
    } else {
      break;
    }
  }
  while (end > start) {
    const char = str[end - 1];
    if (char && punctuation.has(char)) {
      end--;
    } else {
      break;
    }
  }
  return str.slice(start, end);
}

/** Returns a valid UTC ISO datetime, or undefined for missing or invalid input. */
export function parseIsoTimestamp(value: string | null | undefined): string | undefined {
  return value && IsoDatetimeSchema.safeParse(value).success ? value : undefined;
}

/** Returns the completion timestamp of a rate-limit check for the current head. */
export function rateLimitCheckTimestamp(
  checkRun: GitHubCheckRun | undefined,
  headSha: string,
  patterns: readonly RegExp[],
): string | undefined {
  if (!checkRun || checkRun.commitSha !== headSha || checkRun.status !== "completed") {
    return undefined;
  }
  const output = [checkRun.output.title, checkRun.output.summary, checkRun.output.text].join(" ");
  // Construct a fresh RegExp per check so caller-owned global or sticky state is never mutated.
  return patterns.some((pattern) => new RegExp(pattern.source, pattern.flags).test(output))
    ? parseIsoTimestamp(checkRun.completedAt)
    : undefined;
}

/**
 * Validated start and end line numbers for a review thread.
 */
export interface ThreadLineRange {
  readonly startLineNumber?: number;
  readonly lineNumber?: number;
}

function isPositiveIntegerLine(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/**
 * Resolves a review thread's line range without mixing current and original bounds.
 *
 * @param thread Review thread location fields.
 * @returns Validated end lineNumber and optional multiline startLineNumber.
 */
export function resolveThreadLineRange(thread: {
  readonly line: number | null;
  readonly originalLine: number | null;
  readonly startLine?: number | null;
  readonly originalStartLine?: number | null;
}): ThreadLineRange {
  const useCurrent = isPositiveIntegerLine(thread.line);
  const endLine = useCurrent
    ? thread.line
    : isPositiveIntegerLine(thread.originalLine)
      ? thread.originalLine
      : null;
  if (endLine === null) {
    return {};
  }

  const candidateStart = useCurrent ? thread.startLine : thread.originalStartLine;
  if (isPositiveIntegerLine(candidateStart) && candidateStart < endLine) {
    return { startLineNumber: candidateStart, lineNumber: endLine };
  }
  return { lineNumber: endLine };
}
