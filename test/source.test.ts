import { afterEach, describe, expect, it } from "vitest";
import {
  FixtureSource,
  LocalSource,
  loadFixture,
} from "../src/local.js";
import {
  matchesPattern,
  summarize,
  type TreeEntry,
} from "../src/source.js";
import { tempFile, tempTree, type TempTree } from "./helpers.js";

const trees: TempTree[] = [];
afterEach(async () => {
  await Promise.all(trees.splice(0).map((tree) => tree.cleanup()));
});

async function makeTree(files: Record<string, string | Buffer>): Promise<TempTree> {
  const tree = await tempTree(files);
  trees.push(tree);
  return tree;
}

const blob = (path: string, size = 10): TreeEntry => ({ path, type: "blob", size });
const dir = (path: string): TreeEntry => ({ path, type: "tree", size: 0 });

describe("summarize", () => {
  it("derives deterministic facts from the tree", () => {
    const facts = summarize([
      dir("src"),
      blob("README.md"),
      blob("LICENSE"),
      blob("package.json"),
      blob("package-lock.json"),
      blob(".github/workflows/ci.yml"),
      blob("src/a.ts"),
      blob("src/b.js"),
      blob("src/a.test.ts"),
      blob("Dockerfile"),
      blob(".env"),
      blob("image.png", 5_000),
    ]);

    expect(facts.fileCount).toBe(11);
    expect(facts.totalBytes).toBe(5_100);
    expect(facts.languages).toEqual([
      { language: "TypeScript", files: 2 },
      { language: "JavaScript", files: 1 },
    ]);
    expect(facts.manifest).toBe("package.json");
    expect(facts.lockfile).toBe("package-lock.json");
    expect(facts.hasReadme).toBe(true);
    expect(facts.hasLicense).toBe(true);
    expect(facts.hasCi).toBe(true);
    expect(facts.hasTests).toBe(true);
    expect(facts.hasDockerfile).toBe(true);
    expect(facts.hasEnvFile).toBe(true);
    expect(facts.topLevel).toContain("src");
    expect(facts.topLevel).toContain(".env");
  });

  it("reports what is missing", () => {
    const facts = summarize([blob("src/index.ts")]);
    expect(facts.manifest).toBeNull();
    expect(facts.lockfile).toBeNull();
    expect(facts.hasReadme).toBe(false);
    expect(facts.hasCi).toBe(false);
    expect(facts.hasTests).toBe(false);
    expect(facts.hasLicense).toBe(false);
  });
});

describe("matchesPattern", () => {
  it("matches a bare pattern against the file name", () => {
    expect(matchesPattern("src/deep/a.ts", "*.ts")).toBe(true);
    expect(matchesPattern("src/deep/a.js", "*.ts")).toBe(false);
  });

  it("handles single-segment and recursive globs", () => {
    expect(matchesPattern("src/a.ts", "src/*.ts")).toBe(true);
    expect(matchesPattern("src/deep/a.ts", "src/*.ts")).toBe(false);
    expect(matchesPattern("src/deep/a.ts", "src/**/*.ts")).toBe(true);
    expect(matchesPattern("src/a.ts", "src/**/*.ts")).toBe(true);
    expect(matchesPattern("src/deep/a.js", "src/**/*.ts")).toBe(false);
  });

  it("is case-insensitive and treats regex characters literally", () => {
    expect(matchesPattern("SRC/A.TS", "src/*.ts")).toBe(true);
    expect(matchesPattern("src/ax.ts", "src/a?.ts")).toBe(true);
    expect(matchesPattern("src/a.ts", "src/a?.ts")).toBe(false);
    expect(matchesPattern("a+b.ts", "a+b.ts")).toBe(true);
    expect(matchesPattern("aab.ts", "a+b.ts")).toBe(false);
  });
});

describe("LocalSource", () => {
  const files = {
    "README.md": "# Demo\n",
    "LICENSE": "MIT\n",
    "package.json": '{"name":"demo"}\n',
    "package-lock.json": "{}\n",
    ".github/workflows/ci.yml": "name: ci\n",
    ".env": "TOKEN=secret\n",
    "Dockerfile": "FROM node:22\n",
    "src/a.ts": "const needle = 1;\nexport { needle };\n",
    "src/b.js": "module.exports = 1;\n",
    "src/a.test.ts": "export {};\n",
    "node_modules/x/index.js": "module.exports = 2;\n",
    "image.png": Buffer.from([0x89, 0x50, 0x00, 0x01]),
  };

  it("summarizes a directory and skips node_modules", async () => {
    const tree = await makeTree(files);
    const source = new LocalSource(tree.dir);
    const overview = await source.overview();

    expect(overview.ref).toEqual({ owner: "local", name: tree.dir.split(/[\\/]/).pop() });
    expect(overview.facts.fileCount).toBe(11);
    expect(overview.facts.hasCi).toBe(true);
    expect(overview.facts.hasTests).toBe(true);
    expect(overview.facts.lockfile).toBe("package-lock.json");
    expect(overview.files.some((entry) => entry.path.startsWith("node_modules"))).toBe(false);
    expect(overview.url).toBe(tree.dir);
  });

  it("lists files by prefix, pattern and limit", async () => {
    const tree = await makeTree(files);
    const source = new LocalSource(tree.dir);

    const src = await source.listFiles({ prefix: "src", limit: 50 });
    expect(src.map((entry) => entry.path).sort()).toEqual([
      "src/a.test.ts",
      "src/a.ts",
      "src/b.js",
    ]);

    const tests = await source.listFiles({ pattern: "*.test.ts", limit: 50 });
    expect(tests.map((entry) => entry.path)).toEqual(["src/a.test.ts"]);

    const limited = await source.listFiles({ limit: 1 });
    expect(limited).toHaveLength(1);
  });

  it("reads files and refuses paths that leave the repository", async () => {
    const tree = await makeTree(files);
    const source = new LocalSource(tree.dir);

    const file = await source.readFile("src/a.ts", { maxBytes: 1_000 });
    expect(file.text).toContain("const needle = 1;");
    expect(file.bytes).toBeGreaterThan(0);
    expect(file.truncated).toBe(false);

    await expect(source.readFile("nope.ts", { maxBytes: 100 })).rejects.toThrow(
      /does not exist/,
    );
    await expect(source.readFile("../outside.txt", { maxBytes: 100 })).rejects.toThrow(
      /inside the repository/,
    );
    await expect(source.readFile("src/../README.md", { maxBytes: 100 })).rejects.toThrow(
      /inside the repository/,
    );
    await expect(source.readFile("/etc/passwd", { maxBytes: 100 })).rejects.toThrow(
      /inside the repository/,
    );
    await expect(source.readFile("image.png", { maxBytes: 100 })).rejects.toThrow(
      /binary/,
    );
  });

  it("explains a missing directory and a path that is a file", async () => {
    const tree = await makeTree({ "note.txt": "hello" });
    const missing = new LocalSource(tree.path("nope"));
    await expect(missing.overview()).rejects.toThrow(/no such directory/);
    const file = new LocalSource(tree.path("note.txt"));
    await expect(file.overview()).rejects.toThrow(/not a directory/);
  });

  it("truncates reads at maxBytes", async () => {
    const tree = await makeTree({ "note.txt": "hello world" });
    const source = new LocalSource(tree.dir);
    const file = await source.readFile("note.txt", { maxBytes: 5 });
    expect(file.text).toBe("hello");
    expect(file.truncated).toBe(true);
    expect(file.bytes).toBe(11);
  });

  it("searches file contents case-insensitively with line numbers", async () => {
    const tree = await makeTree(files);
    const source = new LocalSource(tree.dir);

    const hits = await source.search("NEEDLE", { limit: 10 });
    expect(hits).toEqual([
      { path: "src/a.ts", line: 1, text: "const needle = 1;" },
      { path: "src/a.ts", line: 2, text: "export { needle };" },
    ]);
    expect(await source.search("nothing-here", { limit: 10 })).toEqual([]);
  });
});

describe("FixtureSource and loadFixture", () => {
  it("serves an in-memory repository", async () => {
    const source = new FixtureSource({
      ref: { owner: "acme", name: "demo" },
      description: "A fixture",
      files: {
        "package.json": '{"name":"demo"}',
        "src/a.ts": "const needle = 1;\nconst second = 2;\n",
      },
    });

    const overview = await source.overview();
    expect(overview.url).toBe("fixture://acme/demo");
    expect(overview.description).toBe("A fixture");
    expect(overview.facts.manifest).toBe("package.json");
    expect(overview.facts.hasReadme).toBe(false);

    const file = await source.readFile("src/a.ts", { maxBytes: 1_000 });
    expect(file.text).toContain("second");
    await expect(source.readFile("missing.ts", { maxBytes: 100 })).rejects.toThrow(
      /does not exist/,
    );

    const hits = await source.search("needle", { limit: 5 });
    expect(hits).toEqual([{ path: "src/a.ts", line: 1, text: "const needle = 1;" }]);

    const files = await source.listFiles({ prefix: "src", limit: 10 });
    expect(files.map((entry) => entry.path)).toEqual(["src/a.ts"]);
  });

  it("loads a fixture JSON file", async () => {
    const fixture = await tempFile(
      "repo.json",
      JSON.stringify({ files: { "README.md": "hi" } }),
    );
    try {
      const source = await loadFixture(fixture.path);
      const overview = await source.overview();
      expect(overview.ref).toEqual({ owner: "fixture", name: "repository" });
      expect(overview.facts.fileCount).toBe(1);
    } finally {
      await fixture.cleanup();
    }
  });

  it("explains an invalid fixture", async () => {
    const badJson = await tempFile("repo.json", "{");
    const badShape = await tempFile("repo.json", JSON.stringify({ files: {} }));
    try {
      await expect(loadFixture(badJson.path)).rejects.toThrow(/not valid JSON/);
      await expect(loadFixture(badShape.path)).rejects.toThrow(/not a repo fixture/);
    } finally {
      await badJson.cleanup();
      await badShape.cleanup();
    }
  });
});
