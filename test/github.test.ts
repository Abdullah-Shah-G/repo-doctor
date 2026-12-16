import { describe, expect, it } from "vitest";
import { GitHubClient, GitHubError, GitHubSource } from "../src/github.js";
import { jsonResponse, queueFetch, type FetchCall } from "./helpers.js";

const repoBody = {
  default_branch: "dev",
  description: "A test repository",
  stargazers_count: 7,
};

const treeBody = {
  truncated: false,
  tree: [
    { path: "src", type: "tree" },
    { path: "src/a.ts", type: "blob", size: 12 },
    { path: "README.md", type: "blob", size: 3 },
  ],
};

function makeSource(
  responses: (Response | Error)[],
  token?: string,
): {
  source: GitHubSource;
  calls: FetchCall[];
  sleeps: number[];
} {
  const queue = queueFetch(responses);
  const sleeps: number[] = [];
  const client = new GitHubClient({
    baseUrl: "https://api.test/",
    token,
    attempts: 2,
    fetchImpl: queue.fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return {
    source: new GitHubSource({ owner: "acme", name: "demo" }, client),
    calls: queue.calls,
    sleeps,
  };
}

describe("GitHubSource overview", () => {
  it("reads the repo, its default branch and the tree once", async () => {
    const { source, calls } = makeSource([
      jsonResponse(repoBody),
      jsonResponse(treeBody),
    ]);

    const first = await source.overview();
    const second = await source.overview();

    expect(first).toBe(second);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe("https://api.test/repos/acme/demo");
    expect(calls[1]?.url).toBe(
      "https://api.test/repos/acme/demo/git/trees/dev?recursive=1",
    );
    expect(first.description).toBe("A test repository");
    expect(first.stars).toBe(7);
    expect(first.defaultBranch).toBe("dev");
    expect(first.facts.fileCount).toBe(2);
    expect(first.facts.languages).toEqual([{ language: "TypeScript", files: 1 }]);
    expect(first.facts.hasReadme).toBe(true);
    expect(first.treeTruncated).toBe(false);
    expect(first.url).toBe("https://github.com/acme/demo");
  });

  it("lists files with prefix, pattern and limit from the cached tree", async () => {
    const { source, calls } = makeSource([
      jsonResponse(repoBody),
      jsonResponse(treeBody),
    ]);
    await source.overview();
    const files = await source.listFiles({ prefix: "src", limit: 10 });
    const tests = await source.listFiles({ pattern: "*.ts", limit: 10 });
    expect(files.map((file) => file.path)).toEqual(["src/a.ts"]);
    expect(tests.map((file) => file.path)).toEqual(["src/a.ts"]);
    expect(calls).toHaveLength(2);
  });

  it("maps 404 to not_found", async () => {
    const { source } = makeSource([new Response("nope", { status: 404 })]);
    await expect(source.overview()).rejects.toMatchObject({
      name: "GitHubError",
      kind: "not_found",
      status: 404,
    });
  });

  it("maps 401 to auth without retrying", async () => {
    const { source, calls, sleeps } = makeSource([
      new Response("bad token", { status: 401 }),
    ]);
    await expect(source.overview()).rejects.toMatchObject({ kind: "auth" });
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("retries a 5xx response and then succeeds", async () => {
    const { source, calls, sleeps } = makeSource([
      new Response("boom", { status: 500 }),
      jsonResponse(repoBody),
      jsonResponse(treeBody),
    ]);
    const overview = await source.overview();
    expect(overview.ref.name).toBe("demo");
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([400]);
  });

  it("gives up after the configured attempts", async () => {
    const { source, calls } = makeSource([
      new Response("boom", { status: 500 }),
      new Response("boom", { status: 502 }),
    ]);
    const error = await source.overview().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubError);
    expect(error).toMatchObject({ kind: "http", status: 502 });
    expect(calls).toHaveLength(2);
  });

  it("honours Retry-After on a 429", async () => {
    const { source, sleeps } = makeSource([
      new Response("slow down", { status: 429, headers: { "retry-after": "1" } }),
      jsonResponse(repoBody),
      jsonResponse(treeBody),
    ]);
    await source.overview();
    expect(sleeps).toEqual([1_000]);
  });

  it("explains an exhausted rate limit instead of retrying", async () => {
    const reset = String(Math.floor(Date.now() / 1_000) + 600);
    const { source, calls } = makeSource([
      new Response("limited", {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset },
      }),
    ]);
    await expect(source.overview()).rejects.toThrow(/rate limit is used up until/);
    expect(calls).toHaveLength(1);
  });

  it("retries a network failure and reports it when it persists", async () => {
    const flaky = makeSource([
      new TypeError("fetch failed"),
      jsonResponse(repoBody),
      jsonResponse(treeBody),
    ]);
    await expect(flaky.source.overview()).resolves.toMatchObject({
      defaultBranch: "dev",
    });
    expect(flaky.sleeps).toEqual([400]);

    const down = makeSource([new TypeError("fetch failed"), new TypeError("fetch failed")]);
    await expect(down.source.overview()).rejects.toMatchObject({
      kind: "network",
      status: 0,
    });
  });

  it("treats a 200 that is not JSON as an HTTP error", async () => {
    const { source, calls } = makeSource([
      new Response("<html>proxy error</html>", { status: 200 }),
    ]);
    await expect(source.overview()).rejects.toMatchObject({ kind: "http", status: 200 });
    expect(calls).toHaveLength(1);
  });
});

describe("GitHubSource files and search", () => {
  it("decodes base64 content and truncates at maxBytes", async () => {
    const text = "hello world";
    const { source, calls } = makeSource([
      jsonResponse(repoBody),
      jsonResponse(treeBody),
      jsonResponse({
        type: "file",
        encoding: "base64",
        content: Buffer.from(text).toString("base64"),
        size: text.length,
      }),
    ]);

    const file = await source.readFile("src/a.ts", { maxBytes: 5 });
    expect(file).toEqual({
      path: "src/a.ts",
      text: "hello",
      bytes: 11,
      truncated: true,
    });
    expect(calls[2]?.url).toBe(
      "https://api.test/repos/acme/demo/contents/src/a.ts?ref=dev",
    );
  });

  it("encodes path segments and refuses directories", async () => {
    const { source, calls } = makeSource([
      jsonResponse(repoBody),
      jsonResponse(treeBody),
      jsonResponse({ type: "dir", size: 0 }),
    ]);
    await expect(
      source.readFile("src/a file.ts", { maxBytes: 100 }),
    ).rejects.toThrow(/is a directory/);
    expect(calls[2]?.url).toContain("/contents/src/a%20file.ts?ref=dev");
  });

  it("explains files that are too large for the contents API", async () => {
    const { source } = makeSource([
      jsonResponse(repoBody),
      jsonResponse(treeBody),
      jsonResponse({ type: "file", encoding: "none", size: 2_000_000 }),
    ]);
    await expect(source.readFile("big.ts", { maxBytes: 100 })).rejects.toMatchObject({
      status: 413,
    });
  });

  it("refuses code search without a token before calling GitHub", async () => {
    const { source, calls } = makeSource([]);
    await expect(source.search("jwt.decode", { limit: 5 })).rejects.toThrow(
      /needs GITHUB_TOKEN/,
    );
    expect(calls).toHaveLength(0);
  });

  it("parses code search results when a token is present", async () => {
    const { source, calls } = makeSource(
      [
        jsonResponse(repoBody),
        jsonResponse(treeBody),
        jsonResponse({
          items: [
            { path: "src/a.ts", text_matches: [{ fragment: "jwt.decode(\n  token)" }] },
          ],
        }),
      ],
      "gh-token",
    );

    await source.overview();
    const hits = await source.search("jwt.decode", { limit: 5 });
    expect(hits).toEqual([
      { path: "src/a.ts", line: 0, text: "jwt.decode( token)" },
    ]);
    expect(calls[2]?.url).toContain("/search/code?q=");
    expect(calls[2]?.url).toContain("repo%3Aacme%2Fdemo");
    expect(calls[2]?.url).toContain("per_page=5");
  });

  it("reports whether the client has a token", () => {
    const queue = queueFetch([]);
    const anonymous = new GitHubClient({ fetchImpl: queue.fetchImpl });
    const authed = new GitHubClient({ token: "x", fetchImpl: queue.fetchImpl });
    expect(anonymous.hasToken).toBe(false);
    expect(authed.hasToken).toBe(true);
  });
});
