import { graphql } from "@octokit/graphql";
import { Octokit } from "@octokit/rest";
import { describe, expect, it, vi } from "vitest";
import { GitHubCollector, GitHubCollectorError } from "../../src/index.js";

const operations = [
  "changed_files",
  "review_threads",
  "thread_comments",
  "conversation_comments",
  "reviews",
  "check_runs",
  "commit_statuses",
] as const;
type Operation = (typeof operations)[number];

function comment(id: number) {
  return {
    id: `comment-${id}`,
    body: "finding",
    author: { login: "reviewer" },
    path: "src/a.ts",
    line: 1,
    originalLine: 1,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    commit: { oid: "head" },
  };
}

function thread(id: number, comments = { nodes: [] as object[], pageInfo: pageInfo(1, 1) }) {
  return {
    id: `thread-${id}`,
    isResolved: false,
    isOutdated: false,
    resolvedBy: null,
    path: "src/a.ts",
    line: 1,
    originalLine: 1,
    comments,
  };
}

function pageInfo(page: number, totalPages: number) {
  return { hasNextPage: page < totalPages, endCursor: page < totalPages ? String(page) : null };
}

function fixture(
  target: Operation,
  itemsPerPage: number,
  totalPages: number,
  formatLink?: (nextHref: string, page: number) => string | undefined,
) {
  let targetPages = 0;
  const response = (data: unknown, url: string, headers: Record<string, string> = {}) => {
    const result = new Response(JSON.stringify(data), {
      headers: { "content-type": "application/json", ...headers },
    });
    Object.defineProperty(result, "url", { value: url });
    return result;
  };
  const nodes = (page: number, mapper: (id: number) => object) =>
    Array.from({ length: itemsPerPage }, (_, index) => mapper((page - 1) * itemsPerPage + index));
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/graphql") {
      const { query, variables } = JSON.parse(String(init?.body)) as {
        query: string;
        variables: { cursor: string | null };
      };
      const page = Number(variables.cursor ?? "0") + 1;
      const operation = query.includes("ChangedFiles")
        ? "changed_files"
        : query.includes("node(id:")
          ? "thread_comments"
          : "review_threads";
      if (operation === target) targetPages += 1;
      const info = operation === target ? pageInfo(page, totalPages) : pageInfo(1, 1);
      if (operation === "changed_files") {
        return response(
          {
            data: {
              repository: {
                pullRequest: {
                  files: {
                    nodes:
                      target === operation ? nodes(page, (id) => ({ path: `src/${id}.ts` })) : [],
                    pageInfo: info,
                  },
                },
              },
            },
          },
          url.href,
        );
      }
      if (operation === "thread_comments") {
        return response(
          { data: { node: { comments: { nodes: nodes(page, comment), pageInfo: info } } } },
          url.href,
        );
      }
      let threads: object[] = target === operation ? nodes(page, (id) => thread(id)) : [];
      if (target === "thread_comments") {
        targetPages += 1;
        threads = [thread(1, { nodes: nodes(1, comment), pageInfo: pageInfo(1, totalPages) })];
      }
      return response(
        {
          data: {
            repository: { pullRequest: { reviewThreads: { nodes: threads, pageInfo: info } } },
          },
        },
        url.href,
      );
    }
    if (url.pathname.endsWith("/pulls/123")) {
      return response(
        {
          head: { sha: "head", ref: "feature", repo: { full_name: "octocat/hello-world" } },
          base: { sha: "base", ref: "main", repo: { full_name: "octocat/hello-world" } },
        },
        url.href,
      );
    }
    if (decodeURIComponent(url.pathname).includes("/contents/")) {
      return response(
        {
          type: "file",
          encoding: "base64",
          content: Buffer.from("verification: true").toString("base64"),
        },
        url.href,
      );
    }
    if (url.pathname.endsWith("/commits")) return response([], url.href);
    const operation = url.pathname.endsWith("/comments")
      ? "conversation_comments"
      : url.pathname.endsWith("/reviews")
        ? "reviews"
        : url.pathname.endsWith("/check-runs")
          ? "check_runs"
          : "commit_statuses";
    const page = Number(url.searchParams.get("page") ?? "1");
    if (operation === target) targetPages += 1;
    const records =
      operation !== target
        ? []
        : nodes(page, (id) => ({
            id,
            body: "finding",
            created_at: "2026-10-01T00:00:00Z",
            updated_at: "2026-10-01T00:00:00Z",
            user: { login: "reviewer" },
            state: "APPROVED",
            commit_id: "head",
            name: `check-${id}`,
            status: "completed",
            conclusion: "success",
            head_sha: "head",
            output: {},
            context: `context-${id}`,
          }));
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    const linkValue =
      operation === target
        ? formatLink
          ? formatLink(next.href, page)
          : page < totalPages
            ? `<${next.href}>; rel="next"`
            : undefined
        : undefined;
    const headers = linkValue === undefined ? {} : { link: linkValue };
    return response(
      operation === "check_runs" ? { total_count: records.length, check_runs: records } : records,
      url.href,
      headers,
    );
  });
  const collector = new GitHubCollector(
    new Octokit({ request: { fetch: fetcher } }),
    graphql.defaults({ request: { fetch: fetcher } }),
  );
  return {
    collect: () =>
      collector.collectPullRequest({ owner: "owner", repo: "repo", pullRequestNumber: 123 }),
    pages: () => targetPages,
  };
}

function resultCount(
  result: Awaited<ReturnType<GitHubCollector["collectPullRequest"]>>,
  operation: Operation,
) {
  switch (operation) {
    case "changed_files":
      return result.changedFilePaths.length;
    case "review_threads":
      return result.reviewThreads.length;
    case "thread_comments":
      return result.reviewThreads[0]?.comments.length;
    case "conversation_comments":
      return result.conversationComments.length;
    case "reviews":
      return result.reviews.length;
    case "check_runs":
      return result.checkRuns.length;
    case "commit_statuses":
      return result.commitStatuses.length;
  }
}

type RestOperation = "conversation_comments" | "reviews" | "check_runs" | "commit_statuses";
const restOperations: readonly RestOperation[] = [
  "conversation_comments",
  "reviews",
  "check_runs",
  "commit_statuses",
];

function restResultIdentifiers(
  result: Awaited<ReturnType<GitHubCollector["collectPullRequest"]>>,
  operation: RestOperation,
): readonly { readonly key: string | number; readonly field: string | null }[] {
  switch (operation) {
    case "conversation_comments":
      return result.conversationComments.map((item) => ({ key: item.id, field: item.body }));
    case "reviews":
      return result.reviews.map((item) => ({ key: item.id, field: item.state }));
    case "check_runs":
      return result.checkRuns.map((item) => ({ key: item.id, field: item.name }));
    case "commit_statuses":
      return result.commitStatuses.map((item) => ({ key: item.context, field: item.state }));
  }
}

function expectedRestIdentifiers(
  operation: RestOperation,
  count: number,
): readonly { readonly key: string | number; readonly field: string | null }[] {
  return Array.from({ length: count }, (_, id) => {
    switch (operation) {
      case "conversation_comments":
        return { key: id, field: "finding" };
      case "reviews":
        return { key: id, field: "APPROVED" };
      case "check_runs":
        return { key: id, field: `check-${id}` };
      case "commit_statuses":
        return { key: `context-${id}`, field: "APPROVED" };
      default: {
        const exhaustive: never = operation;
        return exhaustive;
      }
    }
  });
}

describe.each(operations)("pagination bounds: %s", (operation) => {
  it("accepts exactly 1000 items across 10 complete pages", async () => {
    const subject = fixture(operation, 100, 10);
    expect(resultCount(await subject.collect(), operation)).toBe(1000);
    expect(subject.pages()).toBe(10);
  });

  it("rejects an unfinished connection at page 10 without requesting page 11", async () => {
    const subject = fixture(operation, 1, 11);
    await expect(subject.collect()).rejects.toMatchObject({
      name: "GitHubCollectorError",
      kind: "api",
      message: expect.stringContaining(`Pagination limit exceeded for ${operation}`),
    });
    expect(subject.pages()).toBe(10);
  });

  it("rejects an oversized response rather than truncating it", async () => {
    const subject = fixture(operation, 1001, 1);
    const error = await subject.collect().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(GitHubCollectorError);
    expect(error).toMatchObject({ kind: "api", message: expect.stringContaining("1001 items") });
    expect(subject.pages()).toBe(1);
  });

  it("rejects 1000 items with continuation before requesting another page", async () => {
    const subject = fixture(operation, 100, 11);
    await expect(subject.collect()).rejects.toMatchObject({ kind: "api" });
    expect(subject.pages()).toBe(10);
  });
});

describe.each(restOperations)("REST Link parameter variants: %s", (operation) => {
  it.each([
    '; type="application/json"; rel="next"',
    "; rel=next",
    '; rel="prev next"',
    '; ReL="NeXt"',
  ])("collects all pages with exact IDs and fields for %s", async (parameters) => {
    const subject = fixture(operation, 2, 2, (nextHref, page) =>
      page < 2 ? `<${nextHref}>${parameters}` : undefined,
    );

    const result = await subject.collect();

    expect(restResultIdentifiers(result, operation)).toEqual(expectedRestIdentifiers(operation, 4));
    expect(subject.pages()).toBe(2);
  });

  it.each([
    '; rel="prev"',
    '; rel="next-page"',
    '; rel="notnext"',
    '; title="see; rel=\\"next\\""; rel="prev"',
  ])("does not infer next page for non-next relation %s", async (parameters) => {
    const subject = fixture(operation, 2, 1, (nextHref, page) =>
      page === 1 ? `<${nextHref}>${parameters}` : undefined,
    );

    const result = await subject.collect();

    expect(restResultIdentifiers(result, operation)).toEqual(expectedRestIdentifiers(operation, 2));
    expect(subject.pages()).toBe(1);
  });

  it.each([
    '; type="application/json"; rel="next"',
    "; rel=next",
    '; rel="prev next"',
    '; ReL="NeXt"',
  ])("fails closed at page cap when %s signals continuation", async (parameters) => {
    const subject = fixture(operation, 1, 11, (nextHref) => `<${nextHref}>${parameters}`);

    await expect(subject.collect()).rejects.toMatchObject({
      name: "GitHubCollectorError",
      kind: "api",
      message: expect.stringContaining(`Pagination limit exceeded for ${operation}`),
    });
    expect(subject.pages()).toBe(10);
  });

  it("fails closed at item cap when unquoted rel=next signals continuation", async () => {
    const subject = fixture(operation, 100, 11, (nextHref) => `<${nextHref}>; rel=next`);

    await expect(subject.collect()).rejects.toMatchObject({
      name: "GitHubCollectorError",
      kind: "api",
      message: expect.stringContaining(`Pagination limit exceeded for ${operation}`),
    });
    expect(subject.pages()).toBe(10);
  });
});

describe("REST Link header validation and edge cases", () => {
  it.each([
    [
      "comma-separated entries with prev before next",
      (nextHref: string) =>
        `<https://api.github.com/repos/owner/repo/pulls/123/reviews?page=1>; rel="prev", <${nextHref}>; rel="next"`,
    ],
    [
      "quoted parameter containing comma and escaped quotes before rel=next",
      (nextHref: string) => `<${nextHref}>; title="a, b \\"c\\""; rel=next`,
    ],
    [
      "valueless extension parameter before rel=next",
      (nextHref: string) => `<${nextHref}>; crossorigin; rel="next"`,
    ],
    [
      "identical duplicate rel=next entries",
      (nextHref: string) => `<${nextHref}>; rel="next", <${nextHref}>; rel=next`,
    ],
    [
      "equivalent absolute and relative rel=next entries",
      (nextHref: string) => {
        const parsed = new URL(nextHref);
        return `<${nextHref}>; rel="next", <${parsed.pathname}${parsed.search}>; rel=next`;
      },
    ],
    [
      "canonical repositories ID path",
      (nextHref: string) => {
        const parsed = new URL(nextHref);
        const canonicalPath = parsed.pathname.replace(
          /^\/repos\/[^/]+\/[^/]+/,
          "/repositories/1300192",
        );
        return `<${parsed.origin}${canonicalPath}${parsed.search}>; rel="next"`;
      },
    ],
    [
      "relative same-path URI reference",
      (nextHref: string) => {
        const parsed = new URL(nextHref);
        return `<${parsed.pathname}${parsed.search}>; rel=next`;
      },
    ],
  ])("follows valid next page for %s", async (_label, buildLink) => {
    const subject = fixture("reviews", 2, 2, (nextHref, page) =>
      page < 2 ? buildLink(nextHref) : undefined,
    );

    const result = await subject.collect();

    expect(restResultIdentifiers(result, "reviews")).toEqual(expectedRestIdentifiers("reviews", 4));
    expect(subject.pages()).toBe(2);
  });

  it.each([
    ["whitespace-only Link header", () => "   \t  "],
    [
      "second rel parameter per RFC 8288 Section 3.3",
      (nextHref: string) => `<${nextHref}>; rel="prev"; rel="next"`,
    ],
    [
      "unquoted rel=next inside query string with rel=prev",
      (nextHref: string) => `<${nextHref}&rel=next>; rel="prev"`,
    ],
  ])("does not follow next page for %s", async (_label, buildLink) => {
    const subject = fixture("reviews", 2, 1, (nextHref, page) =>
      page === 1 ? buildLink(nextHref) : undefined,
    );

    const result = await subject.collect();

    expect(restResultIdentifiers(result, "reviews")).toEqual(expectedRestIdentifiers("reviews", 2));
    expect(subject.pages()).toBe(1);
  });

  it.each([
    ["missing angle bracket", () => 'https://api.github.com/reviews?page=2; rel="next"'],
    ["unterminated angle bracket", () => '<https://api.github.com/reviews?page=2; rel="next"'],
    ["empty target URI", () => '<>; rel="next"'],
    ["whitespace in target URI", () => '<https://api.github.com/reviews?page=2 next>; rel="next"'],
    ["missing semicolon separator", (nextHref: string) => `<${nextHref}> rel="next"`],
    ["invalid quote in parameter name", (nextHref: string) => `<${nextHref}>; r"el="next"`],
    ["empty parameter name", (nextHref: string) => `<${nextHref}>; =next`],
    ["unterminated quoted parameter", (nextHref: string) => `<${nextHref}>; rel="next`],
    [
      "trailing backslash escape in quoted parameter",
      (nextHref: string) => `<${nextHref}>; title="abc\\`,
    ],
    ["quote in unquoted parameter", (nextHref: string) => `<${nextHref}>; rel=ne"xt`],
    ["empty parameter value", (nextHref: string) => `<${nextHref}>; rel=`],
    ["valueless rel parameter", (nextHref: string) => `<${nextHref}>; rel`],
    [
      "valueless rel parameter before rel=next",
      (nextHref: string) => `<${nextHref}>; rel; rel="next"`,
    ],
    ["empty quoted rel parameter", (nextHref: string) => `<${nextHref}>; rel=""`],
    [
      "empty list entry between commas",
      (nextHref: string) => `<${nextHref}>; rel="prev", , <${nextHref}>; rel="next"`,
    ],
    ["trailing comma", (nextHref: string) => `<${nextHref}>; rel="next", `],
  ])("fails closed on malformed Link header (%s)", async (_label, buildLink) => {
    const subject = fixture("reviews", 2, 2, (nextHref, page) =>
      page === 1 ? buildLink(nextHref) : undefined,
    );

    await expect(subject.collect()).rejects.toMatchObject({
      name: "GitHubCollectorError",
      kind: "api",
      message: expect.stringContaining("Malformed pagination Link header for reviews"),
    });
    expect(subject.pages()).toBe(1);
  });

  it("fails closed on conflicting resolved rel=next targets", async () => {
    const subject = fixture("reviews", 2, 2, (nextHref, page) =>
      page === 1 ? `<${nextHref}>; rel="next", <${nextHref}&extra=1>; rel="next"` : undefined,
    );

    await expect(subject.collect()).rejects.toMatchObject({
      name: "GitHubCollectorError",
      kind: "api",
      message: expect.stringContaining('Conflicting Link rel="next" targets for reviews'),
    });
    expect(subject.pages()).toBe(1);
  });

  it.each([
    [
      "cross-origin target",
      () => '<https://evil.example/repos/owner/repo/pulls/123/reviews?page=2>; rel="next"',
    ],
    [
      "protocol downgrade target",
      () => '<http://api.github.com/repos/owner/repo/pulls/123/reviews?page=2>; rel="next"',
    ],
    [
      "mismatched path target",
      () => '<https://api.github.com/repos/other/repo/pulls/123/reviews?page=2>; rel="next"',
    ],
    [
      "canonical repository path with mismatched endpoint suffix",
      () => '<https://api.github.com/repositories/1300192/issues/123/comments?page=2>; rel="next"',
    ],
    [
      "canonical repository path with non-numeric repository ID",
      () => '<https://api.github.com/repositories/owner/pulls/123/reviews?page=2>; rel="next"',
    ],
    [
      "embedded credentials target",
      () =>
        '<https://user:pass@api.github.com/repos/owner/repo/pulls/123/reviews?page=2>; rel="next"',
    ],
    ["invalid URL syntax", () => '<http://[::1>; rel="next"'],
  ])("fails closed on untrusted next Link target (%s)", async (_label, buildLink) => {
    const subject = fixture("reviews", 2, 2, (_nextHref, page) =>
      page === 1 ? buildLink() : undefined,
    );

    await expect(subject.collect()).rejects.toMatchObject({
      name: "GitHubCollectorError",
      kind: "api",
    });
    expect(subject.pages()).toBe(1);
  });

  it("fails closed when canonical repository ID changes mid-pagination", async () => {
    const subject = fixture("reviews", 2, 3, (nextHref, page) => {
      const parsed = new URL(nextHref);
      const repoId = page === 1 ? "1300192" : "9999999";
      const canonicalPath = parsed.pathname.replace(
        /^\/(?:repos\/[^/]+\/[^/]+|repositories\/\d+)/,
        `/repositories/${repoId}`,
      );
      return `<${parsed.origin}${canonicalPath}${parsed.search}>; rel="next"`;
    });

    await expect(subject.collect()).rejects.toMatchObject({
      name: "GitHubCollectorError",
      kind: "api",
      message: expect.stringContaining("Untrusted pagination Link target for reviews"),
    });
    expect(subject.pages()).toBe(2);
  });

  function collectWithRestHandler(
    handler: (
      url: URL,
      makeResponse: (data: unknown, url: string, headers?: Record<string, string>) => Response,
    ) => Response | undefined,
  ) {
    const makeResponse = (
      data: unknown,
      url: string,
      headers: Record<string, string> = {},
    ): Response => {
      const result = new Response(JSON.stringify(data), {
        headers: { "content-type": "application/json", ...headers },
      });
      Object.defineProperty(result, "url", { value: url });
      return result;
    };
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/graphql") {
        return makeResponse(
          {
            data: {
              repository: {
                pullRequest: {
                  files: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                },
              },
            },
          },
          url.href,
        );
      }
      if (url.pathname.endsWith("/pulls/123")) {
        return makeResponse(
          {
            head: { sha: "head", ref: "feature", repo: { full_name: "octocat/hello-world" } },
            base: { sha: "base", ref: "main", repo: { full_name: "octocat/hello-world" } },
          },
          url.href,
        );
      }
      if (decodeURIComponent(url.pathname).includes("/contents/")) {
        return makeResponse(
          {
            type: "file",
            encoding: "base64",
            content: Buffer.from("verification: true").toString("base64"),
          },
          url.href,
        );
      }
      const override = handler(url, makeResponse);
      if (override !== undefined) {
        return override;
      }
      return makeResponse(
        url.pathname.endsWith("/check-runs") ? { total_count: 0, check_runs: [] } : [],
        url.href,
      );
    });
    const collector = new GitHubCollector(
      new Octokit({ request: { fetch: fetcher } }),
      graphql.defaults({ request: { fetch: fetcher } }),
    );
    return collector.collectPullRequest({
      owner: "owner",
      repo: "repo",
      pullRequestNumber: 123,
    });
  }

  it("collects bounded ancestry commits across unquoted rel=next without failing at cap", async () => {
    let commitPages = 0;
    const result = await collectWithRestHandler((url, makeResponse) => {
      if (!url.pathname.endsWith("/commits")) {
        return undefined;
      }
      commitPages += 1;
      const page = Number(url.searchParams.get("page") ?? "1");
      const next = new URL(url);
      next.searchParams.set("page", String(page + 1));
      const commits = Array.from({ length: 100 }, (_, index) => ({
        sha: `commit-${page}-${index}`,
      }));
      return makeResponse(commits, url.href, { link: `<${next.href}>; rel=next` });
    });

    expect(commitPages).toBe(10);
    expect(result.ancestorCommitShas).toHaveLength(1000);
    expect(result.ancestorCommitShas).toContain("commit-10-99");
  });

  it("fails closed when a REST array endpoint returns a non-array payload", async () => {
    await expect(
      collectWithRestHandler((url, makeResponse) =>
        url.pathname.endsWith("/reviews") ? makeResponse({ items: [] }, url.href) : undefined,
      ),
    ).rejects.toMatchObject({
      name: "GitHubCollectorError",
      kind: "api",
      message: expect.stringContaining("non-array payload for reviews"),
    });
  });

  it("fails closed when check_runs endpoint omits check_runs array", async () => {
    await expect(
      collectWithRestHandler((url, makeResponse) =>
        url.pathname.endsWith("/check-runs")
          ? makeResponse({ total_count: 1 }, url.href)
          : undefined,
      ),
    ).rejects.toMatchObject({
      name: "GitHubCollectorError",
      kind: "api",
      message: expect.stringContaining("invalid check_runs payload for check_runs"),
    });
  });
});
