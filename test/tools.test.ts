import { beforeAll, describe, expect, it } from "vitest";
import { FixtureSource, LocalSource } from "../src/local.js";
import type { Overview } from "../src/source.js";
import {
  runTool,
  toolDefinitions,
  type ToolContext,
  type ToolOutcome,
} from "../src/tools.js";
import { demoDir } from "./helpers.js";

let source: LocalSource;
let context: ToolContext;

beforeAll(async () => {
  source = new LocalSource(demoDir);
  const overview: Overview = await source.overview();
  context = { source, overview, maxBytes: 24_000 };
});

async function ok(
  name: string,
  args: unknown,
  ctx: ToolContext = context,
): Promise<Record<string, unknown>> {
  const outcome = await runTool(name, args, ctx);
  expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
  return outcome.ok ? (outcome.data as Record<string, unknown>) : {};
}

async function fail(name: string, args: unknown, ctx: ToolContext = context): Promise<string> {
  const outcome = await runTool(name, args, ctx);
  expect(outcome.ok).toBe(false);
  return outcome.ok ? "" : outcome.error;
}

describe("tool definitions", () => {
  it("exposes five typed tools with strict JSON schemas", () => {
    const definitions = toolDefinitions();
    expect(definitions.map((tool) => tool.name)).toEqual([
      "list_files",
      "read_file",
      "search_code",
      "scan_secrets",
      "list_dependencies",
    ]);

    for (const tool of definitions) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.parameters.type).toBe("object");
      expect(tool.parameters.additionalProperties).toBe(false);
    }

    const readFile = definitions.find((tool) => tool.name === "read_file");
    expect(readFile?.parameters.required).toEqual(["path"]);

    // Some providers validate tool calls against this schema on their side.
    // Optional free-text filters must accept "" (and null) instead of minLength 1.
    const scanSecrets = definitions.find((tool) => tool.name === "scan_secrets");
    const scanProps = scanSecrets?.parameters.properties as Record<
      string,
      { anyOf?: { maxLength?: number }[]; minLength?: number }
    >;
    expect(scanProps.prefix?.minLength).toBeUndefined();
    expect(JSON.stringify(scanProps.prefix)).toContain('"type":"string"');
  });
});

describe("tolerant optional arguments", () => {
  it("treats blank and null optional filters as omitted", async () => {
    const files = await ok("list_files", { prefix: "", pattern: "   " });
    expect(files.returned).toBe(5);

    const deps = await ok("list_dependencies", { path: null });
    expect(deps.path).toBe("package.json");
    expect(deps.count).toBe(4);

    const secrets = await ok("scan_secrets", { prefix: "", limit: 20 });
    expect(secrets.scannedFiles).toBe(5);
    expect(secrets.hits).toHaveLength(3);
  });
});

describe("list_files", () => {
  it("filters by prefix and pattern", async () => {
    const src = await ok("list_files", { prefix: "src" });
    expect(src.files.map((file: { path: string }) => file.path).sort()).toEqual([
      "src/db.js",
      "src/server.js",
    ]);

    const js = await ok("list_files", { pattern: "*.js", limit: 1 });
    expect(js.files).toHaveLength(1);
    expect(js.truncated).toBe(true);
    expect(js.limit).toBe(1);
  });

  it("returns nothing for an unknown prefix", async () => {
    const result = await ok("list_files", { prefix: "nope" });
    expect(result.files).toEqual([]);
    expect(result.truncated).toBe(false);
  });
});

describe("read_file", () => {
  it("returns numbered lines and a requested slice", async () => {
    const full = await ok("read_file", { path: "src/server.js" });
    expect(full.totalLines).toBe(30);
    expect(full.numberedText).toContain(" 6| const GITHUB_TOKEN");
    expect(full.numberedText).toContain("21|   const token = jwt.decode");
    expect(full.truncated).toBe(false);

    const slice = await ok("read_file", {
      path: "src/server.js",
      startLine: 20,
      endLine: 22,
    });
    expect(slice.startLine).toBe(20);
    expect(slice.endLine).toBe(22);
    expect(slice.truncated).toBe(true);
    expect(slice.numberedText.split("\n")).toHaveLength(3);
    expect(slice.numberedText).toContain("20| app.get");
  });

  it("reports a line range that does not exist", async () => {
    expect(
      await fail("read_file", { path: "src/db.js", startLine: 999 }),
    ).toContain("has 11 lines");
    expect(await fail("read_file", { path: "nope.txt" })).toContain("does not exist");
  });

  it("caps each read at 80 lines so tool results do not swamp the context", async () => {
    const fixture = new FixtureSource({
      files: {
        "big.txt": Array.from({ length: 120 }, (_, index) => `line ${index + 1}`).join("\n"),
      },
    });
    const outcome = await runTool(
      "read_file",
      { path: "big.txt", startLine: 1, endLine: 120 },
      { source: fixture, overview: await fixture.overview(), maxBytes: 24_000 },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    const data = outcome.data as {
      totalLines: number;
      endLine: number;
      truncated: boolean;
      numberedText: string;
    };
    expect(data.totalLines).toBe(120);
    expect(data.endLine).toBe(80);
    expect(data.truncated).toBe(true);
    expect(data.numberedText).not.toContain("81|");
  });

  it("masks credential-like values before the model sees them", async () => {
    const env = await ok("read_file", { path: ".env" });
    expect(env.numberedText).toContain("2| STRIPE_SECRET_KEY=sk_t***mple");
    expect(env.numberedText).toContain("3| JWT_SECRET=dev-***-use");
    expect(env.numberedText).not.toContain("sk_test_exampleexampleexample");
    expect(env.numberedText).not.toContain("dev-secret-do-not-use");

    const server = await ok("read_file", {
      path: "src/server.js",
      startLine: 6,
      endLine: 6,
    });
    expect(server.numberedText).toContain('const GITHUB_TOKEN = "ghp_***mple";');
    expect(server.numberedText).not.toContain("ghp_exampleexampleexampleexampleexample");
  });
});

describe("search_code", () => {
  it("finds a case-insensitive literal and its line", async () => {
    const result = await ok("search_code", { query: "select *" });
    expect(result.hits).toEqual([
      {
        path: "src/db.js",
        line: 6,
        text: "const result = await client.query(`SELECT * FROM users WHERE id = '${id}'`);",
      },
    ]);
  });

  it("returns no hits for text that is not there", async () => {
    const result = await ok("search_code", { query: "nothing-like-this" });
    expect(result.hits).toEqual([]);
  });

  it("masks secrets in matched lines too", async () => {
    const result = await ok("search_code", { query: "GITHUB_TOKEN" });
    const serialized = JSON.stringify(result);
    expect(serialized).toContain("ghp_***mple");
    expect(serialized).not.toContain("ghp_exampleexampleexampleexampleexample");
  });
});

describe("scan_secrets", () => {
  it("finds the three fixture credentials and masks every value", async () => {
    const result = await ok("scan_secrets", { limit: 20 });
    expect(result.scannedFiles).toBe(5);
    expect(result.hits).toEqual([
      {
        path: ".env",
        line: 2,
        kind: "api-key",
        preview: "STRIPE_SECRET_KEY=sk_t***mple",
      },
      {
        path: ".env",
        line: 3,
        kind: "assigned-secret",
        preview: "JWT_SECRET=dev-***-use",
      },
      {
        path: "src/server.js",
        line: 6,
        kind: "github-token",
        preview: 'const GITHUB_TOKEN = "ghp_***mple";',
      },
    ]);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("sk_test_exampleexampleexample");
    expect(serialized).not.toContain("dev-secret-do-not-use");
    expect(serialized).not.toContain("ghp_exampleexampleexampleexampleexample");
  });

  it("does not flag local variables that hold code", async () => {
    const fixture = new FixtureSource({
      files: {
        "src/app.js":
          'const token = jwt.decode(req.query.token);\nconst apiKey = process.env.API_KEY;\nconst password = "hunter2hunter2";\n',
      },
    });
    const ctx: ToolContext = {
      source: fixture,
      overview: await fixture.overview(),
      maxBytes: 24_000,
    };
    const result = await ok("scan_secrets", { limit: 10 }, ctx);
    expect(result.hits.map((hit: { line: number; kind: string }) => [hit.line, hit.kind])).toEqual([
      [3, "assigned-secret"],
    ]);
    expect(result.hits[0].preview).toContain("hunt***ter2");
  });
});

describe("list_dependencies", () => {
  it("parses the fixture package.json and flags the wildcard", async () => {
    const result = await ok("list_dependencies", {});
    expect(result.path).toBe("package.json");
    expect(result.ecosystem).toBe("npm");
    expect(result.count).toBe(4);
    expect(result.unpinnedCount).toBe(1);
    expect(result.scripts).toEqual(["start"]);
    expect(result.hasTestScript).toBe(false);
    expect(result.dependencies).toEqual([
      { name: "express", spec: "^4.18.2", section: "dependencies", unpinned: false },
      { name: "jsonwebtoken", spec: "8.5.1", section: "dependencies", unpinned: false },
      { name: "lodash", spec: "^4.17.20", section: "dependencies", unpinned: false },
      { name: "request", spec: "*", section: "dependencies", unpinned: true },
    ]);
  });

  async function depsFixture(
    files: Record<string, string>,
    path?: string,
  ): Promise<ToolOutcome> {
    const fixture = new FixtureSource({ files });
    return runTool(
      "list_dependencies",
      path ? { path } : {},
      { source: fixture, overview: await fixture.overview(), maxBytes: 24_000 },
    );
  }

  it("parses requirements.txt and marks unpinned entries", async () => {
    const outcome = await depsFixture({
      "requirements.txt": "flask==3.0.0\nrequests\n-r base.txt\n# comment\n",
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.data).toMatchObject({ ecosystem: "pip", count: 2, unpinnedCount: 1 });
    expect((outcome.data as { dependencies: unknown[] }).dependencies).toEqual([
      { name: "flask", spec: "==3.0.0", section: "requirements", unpinned: false },
      { name: "requests", spec: "(any)", section: "requirements", unpinned: true },
    ]);
  });

  it("parses go.mod blocks and single-line requires", async () => {
    const outcome = await depsFixture({
      "go.mod":
        "module example.com/demo\n\ngo 1.22\n\nrequire (\n\tgithub.com/a/b v1.2.3\n)\n\nrequire github.com/c/d v0.1.0\n",
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.data).toMatchObject({ ecosystem: "go", count: 2, unpinnedCount: 0 });
    expect(
      (outcome.data as { dependencies: { name: string }[] }).dependencies.map(
        (dependency) => dependency.name,
      ),
    ).toEqual([
      "github.com/a/b",
      "github.com/c/d",
    ]);
  });

  it("parses Cargo.toml tables and flags a path-only dependency", async () => {
    const outcome = await depsFixture({
      "Cargo.toml":
        '[package]\nname = "demo"\n\n[dependencies]\nserde = "1.0"\ntokio = { version = "1.2", features = ["full"] }\nlocal = { path = "../local" }\n',
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.data).toMatchObject({ ecosystem: "cargo", count: 3, unpinnedCount: 1 });
    expect((outcome.data as { dependencies: unknown[] }).dependencies).toEqual([
      { name: "local", spec: "(unspecified)", section: "dependencies", unpinned: true },
      { name: "serde", spec: "1.0", section: "dependencies", unpinned: false },
      { name: "tokio", spec: "1.2", section: "dependencies", unpinned: false },
    ]);
  });

  it("explains invalid JSON, unknown manifest types and missing manifests", async () => {
    const badJson = await depsFixture({ "package.json": "{ nope" });
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.error).toContain("not valid JSON");

    const unknown = await depsFixture({ "weird.toml": "a = 1" }, "weird.toml");
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toContain("cannot parse");

    const none = await depsFixture({ "README.md": "hi" });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).toContain("No manifest");
  });
});

describe("runTool validation", () => {
  it("returns an error for an unknown tool", async () => {
    expect(await fail("delete_repo", {})).toContain("no tool named");
  });

  it("returns schema errors instead of throwing", async () => {
    expect(await fail("list_files", { limit: 0 })).toContain("invalid");
    expect(await fail("read_file", { path: 7 })).toContain("invalid");
    expect(await fail("read_file", { path: "x", extra: true })).toContain("invalid");
    expect(await fail("list_files", null)).toContain("invalid");
  });
});
