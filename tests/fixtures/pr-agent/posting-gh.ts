#!/usr/bin/env node
import { readFileSync } from "node:fs";

if (process.argv.includes("POST")) {
  const request: unknown = JSON.parse(readFileSync(0, "utf8"));
  if (typeof request !== "object" || request === null || !("body" in request)) {
    throw new Error("Missing posting body");
  }
  process.stdout.write(JSON.stringify({ id: 101, body: request.body }));
} else if (process.argv.some((arg) => arg.includes("/comments"))) {
  if (process.env.TEST_COMMENTS_PATH) {
    const content = readFileSync(process.env.TEST_COMMENTS_PATH, "utf8");
    if (Buffer.byteLength(content) > 10 * 1024 * 1024) {
      throw new Error("Test comments file exceeds maximum allowable size");
    }
    process.stdout.write(content);
  } else {
    process.stdout.write(process.env.TEST_COMMENTS_JSON ?? "[]");
  }
} else {
  process.stdout.write(process.env.TEST_CURRENT_HEAD ?? "");
}
