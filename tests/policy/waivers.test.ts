import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { GitHubConversationComment } from "../../src/collector/github-collector.js";
import {
  isAuthorizedWaiverActor,
  isQualifiedFindingTarget,
  parseMaintainerWaivers,
} from "../../src/policy/waivers.js";

const HEAD_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const OTHER_SHA = "1111111111111111111111111111111111111111";

function comment(overrides: Partial<GitHubConversationComment> = {}): GitHubConversationComment {
  return {
    id: 100,
    authorLogin: "gordonpn",
    authorType: "User",
    authorAssociation: "OWNER",
    authorPermission: "admin",
    body: `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Verified false positive`,
    bodyDigest: "digest",
    createdAt: "2026-12-01T12:00:00Z",
    updatedAt: null,
    ...overrides,
  };
}

describe("isAuthorizedWaiverActor", () => {
  it.each([
    ["OWNER", "admin"],
    ["OWNER", "maintain"],
    ["OWNER", "write"],
    ["MEMBER", "admin"],
    ["MEMBER", "maintain"],
    ["MEMBER", "write"],
    ["COLLABORATOR", "admin"],
    ["COLLABORATOR", "maintain"],
    ["COLLABORATOR", "write"],
  ] as const)("authorizes %s with repository permission %s", (association, permission) => {
    expect(
      isAuthorizedWaiverActor({
        authorLogin: "maintainer",
        authorType: "User",
        authorAssociation: association,
        authorPermission: permission,
      }),
    ).toBe(true);
  });

  it("accepts a trimmed repository permission", () => {
    expect(
      isAuthorizedWaiverActor({
        authorLogin: "maintainer",
        authorType: "User",
        authorAssociation: "OWNER",
        authorPermission: " WRITE ",
      }),
    ).toBe(true);
  });

  it.each([
    {
      authorLogin: null,
      authorType: "User",
      authorAssociation: "OWNER",
      authorPermission: "admin",
    },
    { authorLogin: "", authorType: "User", authorAssociation: "OWNER", authorPermission: "admin" },
    {
      authorLogin: "helper[bot]",
      authorType: "User",
      authorAssociation: "OWNER",
      authorPermission: "admin",
    },
    {
      authorLogin: "maintainer",
      authorType: "Bot",
      authorAssociation: "OWNER",
      authorPermission: "admin",
    },
    {
      authorLogin: "maintainer",
      authorType: null,
      authorAssociation: "OWNER",
      authorPermission: "admin",
    },
    {
      authorLogin: "maintainer",
      authorType: "User",
      authorAssociation: "CONTRIBUTOR",
      authorPermission: "admin",
    },
    {
      authorLogin: "maintainer",
      authorType: "User",
      authorAssociation: "FIRST_TIME_CONTRIBUTOR",
      authorPermission: "admin",
    },
    {
      authorLogin: "maintainer",
      authorType: "User",
      authorAssociation: "NONE",
      authorPermission: "admin",
    },
    {
      authorLogin: "maintainer",
      authorType: "User",
      authorAssociation: null,
      authorPermission: "admin",
    },
    {
      authorLogin: "maintainer",
      authorType: "User",
      authorAssociation: "OWNER",
      authorPermission: "read",
    },
    {
      authorLogin: "maintainer",
      authorType: "User",
      authorAssociation: "OWNER",
      authorPermission: "triage",
    },
    {
      authorLogin: "maintainer",
      authorType: "User",
      authorAssociation: "OWNER",
      authorPermission: "none",
    },
    {
      authorLogin: "maintainer",
      authorType: "User",
      authorAssociation: "OWNER",
      authorPermission: "",
    },
    {
      authorLogin: "maintainer",
      authorType: "User",
      authorAssociation: "OWNER",
      authorPermission: "unknown",
    },
    {
      authorLogin: "maintainer",
      authorType: "User",
      authorAssociation: "OWNER",
      authorPermission: null,
    },
    { authorLogin: "maintainer", authorType: "User", authorAssociation: "OWNER" },
  ])("rejects unauthorized author %o fail-closed", (actor) => {
    expect(isAuthorizedWaiverActor(actor)).toBe(false);
  });
});

describe("parseMaintainerWaivers", () => {
  it.each(["admin", "maintain", "write"] as const)(
    "accepts an OWNER waiver when repository permission is %s",
    (authorPermission) => {
      const waivers = parseMaintainerWaivers([comment({ authorPermission })], HEAD_SHA);
      expect(waivers).toHaveLength(1);
      expect(waivers[0]?.authorAssociation).toBe("OWNER");
    },
  );

  it.each(["read", "triage", "none"] as const)(
    "rejects an OWNER waiver when repository permission is %s",
    (authorPermission) => {
      expect(parseMaintainerWaivers([comment({ authorPermission })], HEAD_SHA)).toEqual([]);
    },
  );

  it("rejects an OWNER waiver when repository permission is missing", () => {
    const { authorPermission: _permission, ...withoutPermission } = comment();
    expect(parseMaintainerWaivers([withoutPermission], HEAD_SHA)).toEqual([]);
  });

  it("parses valid reviewer and finding waivers across authorized associations and canonicalizes SHA", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 10,
          authorLogin: "owner-user",
          authorAssociation: "OWNER",
          body: [
            `/merge-verdict waive reviewer DeepSeek-Review sha ${HEAD_SHA.toUpperCase()} --reason False positive on line 285`,
            `/merge-verdict waive finding pr-agent:4f6861d5b89f sha ${HEAD_SHA} --reason Intentional fork refresh`,
          ].join("\n"),
        }),
        comment({
          id: 11,
          authorLogin: "member-user",
          authorAssociation: "MEMBER",
          body: `/merge-verdict waive reviewer Sourcery-AI sha ${HEAD_SHA} --reason Quota reset pending`,
          createdAt: "2026-12-01T12:01:00Z",
        }),
        comment({
          id: 12,
          authorLogin: "collab-user",
          authorAssociation: "COLLABORATOR",
          body: `/merge-verdict waive finding Finding-Case-Sensitive sha ${HEAD_SHA} --reason Covered by unit tests`,
          createdAt: "2026-12-01T12:02:00Z",
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers).toEqual([
      {
        targetType: "finding",
        targetId: "Finding-Case-Sensitive",
        headSha: HEAD_SHA,
        actor: "collab-user",
        authorAssociation: "COLLABORATOR",
        reason: "Covered by unit tests",
        commentId: 12,
        createdAt: "2026-12-01T12:02:00Z",
      },
      {
        targetType: "finding",
        targetId: "pr-agent:4f6861d5b89f",
        headSha: HEAD_SHA,
        actor: "owner-user",
        authorAssociation: "OWNER",
        reason: "Intentional fork refresh",
        commentId: 10,
        createdAt: "2026-12-01T12:00:00Z",
      },
      {
        targetType: "reviewer",
        targetId: "deepseek-review",
        headSha: HEAD_SHA,
        actor: "owner-user",
        authorAssociation: "OWNER",
        reason: "False positive on line 285",
        commentId: 10,
        createdAt: "2026-12-01T12:00:00Z",
      },
      {
        targetType: "reviewer",
        targetId: "sourcery-ai",
        headSha: HEAD_SHA,
        actor: "member-user",
        authorAssociation: "MEMBER",
        reason: "Quota reset pending",
        commentId: 11,
        createdAt: "2026-12-01T12:01:00Z",
      },
    ]);
  });

  it("deduplicates by target keeping the latest timestamp, comment ID, and line order", () => {
    const newerTimestampLowerId = parseMaintainerWaivers(
      [
        comment({
          id: 30,
          createdAt: "2026-12-01T12:06:00Z",
          body: `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Newer timestamp wins`,
        }),
        comment({
          id: 31,
          createdAt: "2026-12-01T12:04:00Z",
          body: `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Older timestamp higher id`,
        }),
      ],
      HEAD_SHA,
    );
    expect(newerTimestampLowerId).toHaveLength(1);
    expect(newerTimestampLowerId[0]?.commentId).toBe(30);
    expect(newerTimestampLowerId[0]?.reason).toBe("Newer timestamp wins");

    const sameTimestampTiebreak = parseMaintainerWaivers(
      [
        comment({
          id: 20,
          createdAt: "2026-12-01T12:05:00Z",
          body: `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Newer comment`,
        }),
        comment({
          id: 22,
          createdAt: "2026-12-01T12:05:00Z",
          body: [
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Same timestamp line 1`,
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Same timestamp line 2`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );
    expect(sameTimestampTiebreak).toHaveLength(1);
    expect(sameTimestampTiebreak[0]?.reason).toBe("Same timestamp line 2");
    expect(sameTimestampTiebreak[0]?.commentId).toBe(22);
  });

  it("normalizes reviewer prefix casing in qualified finding targets without folding finding IDs", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 40,
          body: `/merge-verdict waive finding DeepSeek-Review/Finding-ABC sha ${HEAD_SHA} --reason Scoped finding`,
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers).toHaveLength(1);
    expect(waivers[0]?.targetType).toBe("finding");
    expect(waivers[0]?.targetId).toBe("deepseek-review/Finding-ABC");
  });

  it("ignores unauthorized comments, wrong SHAs, empty reasons, code blocks, and blockquotes", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 1,
          authorAssociation: "CONTRIBUTOR",
          body: `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Contributor`,
        }),
        comment({
          id: 2,
          authorType: "Bot",
          body: `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Bot type`,
        }),
        comment({
          id: 3,
          authorLogin: "ci-helper[bot]",
          body: `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Bot login`,
        }),
        comment({
          id: 4,
          body: [
            `/merge-verdict waive reviewer deepseek-review sha ${OTHER_SHA} --reason Previous commit`,
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA.slice(0, 7)} --reason Short SHA`,
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason   `,
            `> /merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Quoted`,
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Lazy blockquote continuation`,
            "",
            `    /merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Four-space indented`,
            `\t/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Tab indented`,
            "```markdown",
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Backtick fenced`,
            "```",
            "~~~",
            `/merge-verdict waive finding f1 sha ${HEAD_SHA} --reason Tilde fenced`,
            "~~~",
          ].join("\n"),
        }),
        comment({ id: 5, body: null }),
      ],
      HEAD_SHA,
    );

    expect(waivers).toEqual([]);
  });

  it("ignores HTML comment blocks and keeps their markers inert inside fences", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          body: [
            "<!--",
            `/merge-verdict waive reviewer hidden sha ${HEAD_SHA} --reason Hidden command`,
            "-->",
            "```",
            "<!--",
            "```",
            `/merge-verdict waive reviewer visible sha ${HEAD_SHA} --reason Visible command`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );
    expect(waivers.map((waiver) => waiver.targetId)).toEqual(["visible"]);
  });

  it("ignores waivers between HTML comment markers that do not start the line", () => {
    const command = (reviewer: string, reason: string) =>
      `/merge-verdict waive reviewer ${reviewer} sha ${HEAD_SHA} --reason ${reason}`;
    const waivers = parseMaintainerWaivers(
      [
        comment({
          body: [
            `${command("before", "Shown before opener")} <!--`,
            command("hidden", "Hidden command"),
            "-->",
            "- <!--",
            command("listed", "Listed hidden"),
            "--> <!--",
            command("reopened", "Second comment"),
            "-->",
            `<!-- note --> ${command("visible", "After close")}`,
          ].join("\n"),
        }),
        comment({
          id: 101,
          body: [
            "<!-- closed -->",
            command("afterline", "After a comment that ends the line"),
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers.map((waiver) => waiver.targetId)).toEqual(["afterline", "before", "visible"]);
  });

  it("honors an HTML comment closer when a fence-like line sits inside the comment", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          body: [
            "<!--",
            "```",
            "-->",
            `/merge-verdict waive reviewer visible sha ${HEAD_SHA} --reason Example`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers.map((waiver) => waiver.targetId)).toEqual(["visible"]);
  });

  it("honors the first closer in raw HTML even when backticks surround it", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          body: [
            "<!--",
            "`-->`",
            `/merge-verdict waive reviewer after-first sha ${HEAD_SHA} --reason After first closer`,
            "-->",
            `/merge-verdict waive reviewer visible sha ${HEAD_SHA} --reason After real closer`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers.map((waiver) => waiver.targetId)).toEqual(["after-first", "visible"]);
  });

  it.each(["\n", "\r\n", "\r"])(
    "keeps escaped-backtick comments hidden with %j endings",
    (ending) => {
      const body = readFileSync(
        new URL("../fixtures/waivers/escaped-backticks.md", import.meta.url),
        "utf8",
      ).replaceAll("\n", ending);
      const waivers = parseMaintainerWaivers([comment({ body })], HEAD_SHA);
      expect(waivers.map((waiver) => waiver.targetId)).toEqual(["visible"]);
    },
  );

  it.each(["\n", "\r\n", "\r"])(
    "does not join single-line code spans across %j endings",
    (ending) => {
      const body = readFileSync(
        new URL("../fixtures/waivers/comment-line-endings.md", import.meta.url),
        "utf8",
      ).replaceAll("\n", ending);
      const waivers = parseMaintainerWaivers([comment({ body })], HEAD_SHA);
      expect(waivers.map((waiver) => waiver.targetId)).toEqual(["visible"]);
    },
  );

  it.each(["even-backslashes", "code-span-backslash-closer", "raw-inline-comment"])(
    "honors comment precedence in %s",
    (fixture) => {
      const body = readFileSync(
        new URL(`../fixtures/waivers/${fixture}.md`, import.meta.url),
        "utf8",
      );
      const waivers = parseMaintainerWaivers([comment({ body })], HEAD_SHA);
      expect(waivers.map((waiver) => waiver.targetId)).toEqual(["visible"]);
    },
  );

  it("keeps a comment hidden after unmatched and escaped backticks across mixed endings", () => {
    const body: unknown = JSON.parse(
      readFileSync(
        new URL("../fixtures/waivers/mixed-comment-line-endings.json", import.meta.url),
        "utf8",
      ),
    );
    if (typeof body !== "string") throw new Error("Expected a waiver comment fixture");
    const waivers = parseMaintainerWaivers([comment({ body })], HEAD_SHA);
    expect(waivers.map((waiver) => waiver.targetId)).toEqual(["visible"]);
  });

  it("does not pair a stray backtick inside a closed HTML comment with backticks after it", () => {
    const guarded = parseMaintainerWaivers(
      [
        comment({
          id: 110,
          body: [
            "<!-- ` --> `<!--`",
            `/merge-verdict waive reviewer visible sha ${HEAD_SHA} --reason Guarded opener after stray comment backtick`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );
    expect(guarded.map((waiver) => waiver.targetId)).toEqual(["visible"]);

    const unmatched = parseMaintainerWaivers(
      [
        comment({
          id: 111,
          body: [
            "<!-- ` --> ` <!--",
            `/merge-verdict waive reviewer hidden sha ${HEAD_SHA} --reason Hidden after unmatched backtick`,
            "-->",
            `/merge-verdict waive reviewer visible sha ${HEAD_SHA} --reason Visible after real closer`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );
    expect(unmatched.map((waiver) => waiver.targetId)).toEqual(["visible"]);
  });

  it("distinguishes code-span openers and escaped backticks before real HTML comments", () => {
    const inlineThenComment = parseMaintainerWaivers(
      [
        comment({
          id: 112,
          body: [
            "`<!--` <!--",
            `/merge-verdict waive reviewer hidden sha ${HEAD_SHA} --reason Hidden after guarded opener`,
            "-->",
            `/merge-verdict waive reviewer visible sha ${HEAD_SHA} --reason Visible after real closer`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );
    expect(inlineThenComment.map((waiver) => waiver.targetId)).toEqual(["visible"]);

    const escapedBacktick = parseMaintainerWaivers(
      [
        comment({
          id: 113,
          body: [
            "\\`<!--",
            `/merge-verdict waive reviewer hidden sha ${HEAD_SHA} --reason Hidden after escaped backtick`,
            "-->",
            `/merge-verdict waive reviewer visible sha ${HEAD_SHA} --reason Visible after real closer`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );
    expect(escapedBacktick.map((waiver) => waiver.targetId)).toEqual(["visible"]);

    const multiBacktickSpan = parseMaintainerWaivers(
      [
        comment({
          id: 115,
          body: [
            "`` `<!--` ``",
            `/merge-verdict waive reviewer visible sha ${HEAD_SHA} --reason Guarded by double-backtick span`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );
    expect(multiBacktickSpan.map((waiver) => waiver.targetId)).toEqual(["visible"]);

    const repeatedUnclosed = parseMaintainerWaivers(
      [
        comment({
          id: 116,
          body: [
            "`a `b <!--",
            `/merge-verdict waive reviewer hidden sha ${HEAD_SHA} --reason Hidden after repeated unclosed backtick`,
            "-->",
            `/merge-verdict waive reviewer visible sha ${HEAD_SHA} --reason Visible after closer`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );
    expect(repeatedUnclosed.map((waiver) => waiver.targetId)).toEqual(["visible"]);
  });

  it("scans many adjacent HTML comments linearly without quadratic blowup", () => {
    const startMs = performance.now();
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 114,
          body: `${"<!---->".repeat(5000)}/merge-verdict waive reviewer visible sha ${HEAD_SHA} --reason Linear scan`,
        }),
      ],
      HEAD_SHA,
    );
    const elapsedMs = performance.now() - startMs;

    expect(waivers.map((waiver) => waiver.targetId)).toEqual(["visible"]);
    expect(elapsedMs).toBeLessThan(1000);
  });

  it("finds a trailing comment opener only once across consecutive code spans", () => {
    const line = `${"`x` ".repeat(24)}<!--`;
    const body = [
      line,
      `/merge-verdict waive reviewer hidden sha ${HEAD_SHA} --reason Inside comment`,
      "-->",
      `/merge-verdict waive reviewer visible sha ${HEAD_SHA} --reason After comment`,
    ].join("\n");
    const indexOf = String.prototype.indexOf;
    let openerSearches = 0;
    const spy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (
      this: string,
      search: string,
      position?: number,
    ): number {
      if (this === line && search === "<!--") openerSearches += 1;
      return indexOf.call(this, search, position);
    });
    try {
      const waivers = parseMaintainerWaivers([comment({ body })], HEAD_SHA);
      expect(waivers.map((waiver) => waiver.targetId)).toEqual(["visible"]);
    } finally {
      spy.mockRestore();
    }
    expect(openerSearches).toBe(1);
  });

  it("does not let an unterminated HTML marker inside a fence hide a later waiver", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          body: [
            "```",
            "<!--",
            `/merge-verdict waive reviewer fenced sha ${HEAD_SHA} --reason Fenced`,
            "```",
            `/merge-verdict waive reviewer visible sha ${HEAD_SHA} --reason After fence`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers.map((waiver) => waiver.targetId)).toEqual(["visible"]);
  });

  it("ignores a waiver after a blockquote line that opens an HTML comment", () => {
    const command = (reviewer: string, reason: string) =>
      `/merge-verdict waive reviewer ${reviewer} sha ${HEAD_SHA} --reason ${reason}`;
    const waivers = parseMaintainerWaivers(
      [
        comment({
          body: [
            "> <!-- draft",
            "",
            command("hidden", "Draft"),
            "-->",
            command("visible", "Shown"),
          ].join("\n"),
        }),
        comment({
          id: 104,
          body: ["> ordinary quote", "", command("after-quote", "After an ordinary quote")].join(
            "\n",
          ),
        }),
        comment({
          id: 105,
          body: [
            "> <!-- note -->",
            "",
            command("quote-closed", "After a comment that starts and ends on the quote"),
          ].join("\n"),
        }),
        comment({
          id: 106,
          body: [
            "<!--",
            `> --> ${command("quoted-closer", "On the quoted closer")}`,
            "",
            command("after-quoted-closer", "After the quoted closer"),
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers.map((waiver) => waiver.targetId)).toEqual([
      "after-quote",
      "after-quoted-closer",
      "quote-closed",
      "visible",
    ]);
  });

  it("keeps an unterminated HTML comment closed through a blank line", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          body: [
            "<!-- draft",
            "",
            `/merge-verdict waive reviewer hidden sha ${HEAD_SHA} --reason Still hidden`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers).toEqual([]);
  });

  it("does not let an HTML marker outside a fence expose a command inside the fence", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          body: [
            "`<!--`",
            "```",
            `--> /merge-verdict waive reviewer hidden sha ${HEAD_SHA} --reason Fenced`,
            "```",
            "-->",
            `/merge-verdict waive reviewer visible sha ${HEAD_SHA} --reason After fence`,
          ].join("\n"),
        }),
        comment({
          id: 102,
          body: [
            "<!--",
            "```",
            `/merge-verdict waive reviewer also-hidden sha ${HEAD_SHA} --reason Inside later fence`,
            "-->",
            "```",
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers.map((waiver) => waiver.targetId)).toEqual(["visible"]);
  });

  it("keeps a comment reopened after its closer when spaces precede the next opener", () => {
    const command = (reviewer: string, reason: string) =>
      `/merge-verdict waive reviewer ${reviewer} sha ${HEAD_SHA} --reason ${reason}`;
    const waivers = parseMaintainerWaivers(
      [
        comment({
          body: [
            "<!--",
            "-->    <!--",
            command("hidden", "Hidden"),
            "-->",
            command("visible", "Shown"),
          ].join("\n"),
        }),
        comment({
          id: 103,
          body: [
            "<!--",
            `--> ${command("before", "Shown before the reopened comment")} <!--`,
            command("after-open", "Hidden by the reopened comment"),
            "-->",
            command("after", "Shown after the second closer"),
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers.map((waiver) => waiver.targetId)).toEqual(["after", "before", "visible"]);
  });

  it("does not trap fence state on inline backticks or indented fence markers", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 50,
          body: [
            "```/merge-verdict waive reviewer inline-ignore```",
            "    ```markdown",
            "```",
            "    ```",
            `/merge-verdict waive reviewer inside-fenced-indented-closer sha ${HEAD_SHA} --reason Still fenced`,
            "```",
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Still active outside fences`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers).toHaveLength(1);
    expect(waivers[0]?.targetId).toBe("deepseek-review");
  });

  it("keeps commands inside a list-item fence and still accepts a later standalone command", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 70,
          body: [
            "- ```text",
            `  /merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Example only`,
            "  ```",
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Outside list fence`,
          ].join("\n"),
        }),
        comment({
          id: 71,
          body: [
            "1. ```",
            `/merge-verdict waive reviewer other-review sha ${HEAD_SHA} --reason Unclosed numbered fence`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers).toEqual([
      expect.objectContaining({
        targetId: "deepseek-review",
        reason: "Outside list fence",
        commentId: 70,
      }),
    ]);
  });

  it("ignores waiver commands inside nested list fences and later fences in the same item", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 72,
          body: [
            "- - ```text",
            "  /merge-verdict waive reviewer deepseek-review sha " +
              `${HEAD_SHA} --reason Nested marker`,
            "  ```",
            "- item",
            "    ```text",
            "  /merge-verdict waive reviewer deepseek-review sha " +
              `${HEAD_SHA} --reason Continuation fence`,
            "    ```",
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason After list item`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers).toEqual([
      expect.objectContaining({
        targetId: "deepseek-review",
        reason: "After list item",
        commentId: 72,
      }),
    ]);
  });

  it("keeps list-fence commands inert when a deeper backtick line is not the closer", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 73,
          body: [
            "- item",
            "    ```text",
            `  /merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Inside`,
            "      ```",
            `  /merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Still inside`,
            "    ```",
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason After real closer`,
          ].join("\n"),
        }),
        comment({
          id: 74,
          body: [
            "- item",
            "",
            "      ```text",
            `/merge-verdict waive reviewer other-review sha ${HEAD_SHA} --reason Not swallowed`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers.map((waiver) => waiver.reason)).toEqual(["After real closer", "Not swallowed"]);
  });

  it("does not treat five spaces after a marker as a fence and keeps an outer-item fence closed", () => {
    const markerCode = `${"-".concat(" ".repeat(5))}`.concat("```text");
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 75,
          body: [
            markerCode,
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Not a marker fence`,
          ].join("\n"),
        }),
        comment({
          id: 76,
          body: [
            "- outer",
            "  - inner",
            "    ```text",
            `  /merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Inside outer fence`,
            "    ```",
            `/merge-verdict waive reviewer other-review sha ${HEAD_SHA} --reason After nested fence`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(
      waivers.map((waiver) => ({ reason: waiver.reason, commentId: waiver.commentId })),
    ).toEqual([
      { reason: "Not a marker fence", commentId: 75 },
      { reason: "After nested fence", commentId: 76 },
    ]);
  });

  it("ignores a waiver command inside a tab-indented fence in a list item", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 78,
          body: [
            "- item",
            "\t```text",
            `  /merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Example only`,
            "  ```",
            `/merge-verdict waive reviewer other-review sha ${HEAD_SHA} --reason Outside tab list fence`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers.map((waiver) => waiver.reason)).toEqual(["Outside tab list fence"]);
  });

  it("ignores a waiver command inside a tab fence after a deeper list item ends", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 80,
          body: [
            "- outer",
            "   - deep",
            "\t```text",
            `  /merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Hidden after tab dedent`,
            "  ```",
            `/merge-verdict waive reviewer other-review sha ${HEAD_SHA} --reason After tab dedent fence`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers.map((waiver) => waiver.reason)).toEqual(["After tab dedent fence"]);
  });

  it("accepts a command after an unindented closer ends a list fence", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 79,
          body: [
            "- ```text",
            "  example",
            "```",
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason After unindented closer`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers.map((waiver) => waiver.reason)).toEqual(["After unindented closer"]);
  });

  it("does not close a list fence on a tab that sits past the first four columns", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 77,
          body: [
            "- ```text",
            "    \t```",
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason After false tab closer`,
            "  ```",
            `/merge-verdict waive reviewer other-review sha ${HEAD_SHA} --reason Outside tab fence`,
          ].join("\n"),
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers.map((waiver) => waiver.reason)).toEqual(["Outside tab fence"]);
  });

  it("treats only an interior slash as a qualified finding target", () => {
    expect(isQualifiedFindingTarget("reviewer/f")).toBe(true);
    expect(isQualifiedFindingTarget("reviewer/f/extra")).toBe(true);
    expect(isQualifiedFindingTarget("f")).toBe(false);
    expect(isQualifiedFindingTarget("/f")).toBe(false);
    expect(isQualifiedFindingTarget("f/")).toBe(false);
    expect(isQualifiedFindingTarget("/")).toBe(false);
  });

  it("returns empty when target headSha is not a 40-char hex SHA", () => {
    expect(parseMaintainerWaivers([comment()], "head-sha")).toEqual([]);
  });

  it("rejects incomplete commands, non-commands, and schema-invalid comments", () => {
    const waivers = parseMaintainerWaivers(
      [
        comment({
          id: 60,
          body: [
            "/merge-verdict",
            "/merge-verdict waive",
            "/merge-verdict nope reviewer deepseek-review",
            `/merge-verdict waive reviewer`,
            `/merge-verdict waive reviewer deepseek-review commit ${HEAD_SHA} --reason Wrong keyword`,
            `/merge-verdict waive reviewer deepseek-review sha`,
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --because Not a reason flag`,
            "`not-a-fence",
            "~~",
            "```js`not-a-fence",
            `/merge-verdict waive reviewer deepseek-review sha ${HEAD_SHA} --reason Info string backtick does not open a fence`,
          ].join("\n"),
        }),
        comment({
          id: 0,
          body: `/merge-verdict waive reviewer schema-id sha ${HEAD_SHA} --reason Non-positive comment id`,
        }),
        comment({
          id: 61,
          createdAt: "",
          body: `/merge-verdict waive reviewer schema-time sha ${HEAD_SHA} --reason Empty timestamp`,
        }),
      ],
      HEAD_SHA,
    );

    expect(waivers).toEqual([
      expect.objectContaining({
        targetId: "deepseek-review",
        reason: "Info string backtick does not open a fence",
        commentId: 60,
      }),
    ]);
  });
});
