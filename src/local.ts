import { readdir, readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, resolve, sep } from "node:path";
import {
  FixtureRepoSchema,
  isTextPath,
  matchesPattern,
  summarize,
  type FileContent,
  type ListQuery,
  type Overview,
  type RepoSource,
  type SearchHit,
  type TreeEntry,
} from "./source.js";
import type { RepoRef } from "./repo.js";

const SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "bower_components",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  "vendor",
  "Pods",
  ".gradle",
  ".idea",
  ".vscode",
]);

const MAX_TREE_FILES = 5_000;
const MAX_READ_BYTES = 1_000_000;
const MAX_SEARCH_BYTES = 200_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertRelative(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) {
    throw new Error("Give me a file path, not an empty string.");
  }
  if (isAbsolute(path) || normalized.split("/").includes("..")) {
    throw new Error(`Paths must stay inside the repository: ${path}`);
  }
  return normalized;
}

function ensureInside(root: string, path: string): string {
  const resolved = resolve(root, path);
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (resolved !== root && !resolved.startsWith(prefix)) {
    throw new Error(`Paths must stay inside the repository: ${path}`);
  }
  return resolved;
}

async function walk(root: string): Promise<{ files: TreeEntry[]; truncated: boolean }> {
  const files: TreeEntry[] = [];
  let truncated = false;

  async function visit(relative: string): Promise<void> {
    if (files.length >= MAX_TREE_FILES) {
      truncated = true;
      return;
    }

    let entries;
    try {
      entries = await readdir(resolve(root, relative), { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (files.length >= MAX_TREE_FILES) {
        truncated = true;
        return;
      }

      const child = relative ? `${relative}/${entry.name}` : entry.name;

      if (entry.isSymbolicLink()) {
        continue;
      }

      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          files.push({ path: child, type: "tree", size: 0 });
          await visit(child);
        }
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      let size: number;
      try {
        size = (await stat(resolve(root, child))).size;
      } catch {
        continue;
      }

      files.push({ path: child, type: "blob", size });
    }
  }

  await visit("");
  return { files, truncated };
}

async function readTextFile(
  root: string,
  path: string,
  maxBytes: number,
): Promise<FileContent> {
  const relative = assertRelative(path);
  const absolute = ensureInside(root, relative);

  let info;
  try {
    info = await stat(absolute);
  } catch {
    throw new Error(`${relative} does not exist in this repository.`);
  }

  if (info.isDirectory()) {
    throw new Error(`${relative} is a directory; read_file reads files.`);
  }

  if (info.size > MAX_READ_BYTES) {
    throw new Error(
      `${relative} is ${info.size} bytes, too large to read (limit ${MAX_READ_BYTES}).`,
    );
  }

  const buffer = await readFile(absolute);
  if (buffer.subarray(0, 8_000).includes(0)) {
    throw new Error(`${relative} looks binary; I only read text files.`);
  }

  const text = buffer.toString("utf8");
  const truncated = text.length > maxBytes;

  return {
    path: relative,
    text: truncated ? text.slice(0, maxBytes) : text,
    bytes: buffer.byteLength,
    truncated,
  };
}

async function searchTextFiles(
  root: string,
  files: TreeEntry[],
  query: string,
  limit: number,
): Promise<SearchHit[]> {
  const needle = query.toLowerCase();
  const hits: SearchHit[] = [];
  let scanned = 0;

  for (const file of files) {
    if (scanned >= 1_500 || hits.length >= limit) {
      break;
    }
    if (file.type !== "blob" || file.size > MAX_SEARCH_BYTES || !isTextPath(file.path)) {
      continue;
    }

    scanned += 1;
    let text: string;
    try {
      const buffer = await readFile(ensureInside(root, file.path));
      text = buffer.toString("utf8");
    } catch {
      continue;
    }

    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (line.toLowerCase().includes(needle)) {
        hits.push({
          path: file.path,
          line: index + 1,
          text: line.trim().slice(0, 240),
        });
        if (hits.length >= limit) {
          break;
        }
      }
    }
  }

  return hits;
}

/** Reads a repository from a directory on this machine. */
export class LocalSource implements RepoSource {
  readonly ref: RepoRef;
  private readonly root: string;
  private readonly display: string;
  private cachedOverview: Promise<Overview> | null = null;

  constructor(directory: string) {
    this.root = resolve(directory);
    this.display = directory;
    this.ref = {
      owner: "local",
      name: basename(this.root).replace(/[^A-Za-z0-9._-]/g, "-") || "repository",
    };
  }

  get directory(): string {
    return this.root;
  }

  overview(): Promise<Overview> {
    this.cachedOverview ??= this.buildOverview();
    return this.cachedOverview;
  }

  private async buildOverview(): Promise<Overview> {
    let info;
    try {
      info = await stat(this.root);
    } catch {
      throw new Error(`Cannot read ${this.root}: no such directory.`);
    }
    if (!info.isDirectory()) {
      throw new Error(`${this.root} is not a directory.`);
    }

    const { files, truncated } = await walk(this.root);

    return {
      ref: this.ref,
      url: this.display,
      description: null,
      stars: 0,
      defaultBranch: "local",
      files,
      facts: summarize(files),
      treeTruncated: truncated,
    };
  }

  async listFiles(query: ListQuery): Promise<TreeEntry[]> {
    const { files } = await this.overview();
    const prefix = query.prefix?.replace(/^\/+/, "").replace(/\/+$/, "");

    return files
      .filter((entry) => entry.type === "blob")
      .filter((entry) =>
        prefix ? entry.path === prefix || entry.path.startsWith(`${prefix}/`) : true,
      )
      .filter((entry) => (query.pattern ? matchesPattern(entry.path, query.pattern) : true))
      .slice(0, query.limit);
  }

  readFile(path: string, query: { maxBytes: number }): Promise<FileContent> {
    return readTextFile(this.root, path, query.maxBytes);
  }

  async search(query: string, options: { limit: number }): Promise<SearchHit[]> {
    const { files } = await this.overview();
    return searchTextFiles(this.root, files, query, options.limit);
  }
}

export type FixtureRepo = {
  ref?: RepoRef;
  description?: string | null;
  files: Record<string, string>;
};

function fixtureTree(files: Record<string, string>): TreeEntry[] {
  const blobs: TreeEntry[] = Object.entries(files).map(([path, text]) => ({
    path: path.replace(/\\/g, "/").replace(/^\/+/, ""),
    type: "blob",
    size: Buffer.byteLength(text, "utf8"),
  }));

  const directories = new Set<string>();
  for (const blob of blobs) {
    const parts = blob.path.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      directories.add(parts.slice(0, index).join("/"));
    }
  }

  return [
    ...[...directories].sort().map<TreeEntry>((path) => ({
      path,
      type: "tree",
      size: 0,
    })),
    ...blobs,
  ];
}

/** An in-memory repository, for tests and for `--fixture`. */
export class FixtureSource implements RepoSource {
  readonly ref: RepoRef;
  readonly description: string | null;
  private readonly files: TreeEntry[];
  private readonly contents: Map<string, string>;
  private readonly treeTruncated = false;

  constructor(fixture: FixtureRepo) {
    this.ref = fixture.ref ?? { owner: "fixture", name: "repository" };
    this.description = fixture.description ?? null;
    this.contents = new Map(
      Object.entries(fixture.files).map(([path, text]) => [
        path.replace(/\\/g, "/").replace(/^\/+/, ""),
        text,
      ]),
    );
    this.files = fixtureTree(fixture.files);
  }

  overview(): Promise<Overview> {
    return Promise.resolve({
      ref: this.ref,
      url: `fixture://${this.ref.owner}/${this.ref.name}`,
      description: this.description,
      stars: 0,
      defaultBranch: "main",
      files: this.files,
      facts: summarize(this.files),
      treeTruncated: this.treeTruncated,
    });
  }

  async listFiles(query: ListQuery): Promise<TreeEntry[]> {
    const { files } = await this.overview();
    const prefix = query.prefix?.replace(/^\/+/, "").replace(/\/+$/, "");

    return files
      .filter((entry) => entry.type === "blob")
      .filter((entry) =>
        prefix ? entry.path === prefix || entry.path.startsWith(`${prefix}/`) : true,
      )
      .filter((entry) => (query.pattern ? matchesPattern(entry.path, query.pattern) : true))
      .slice(0, query.limit);
  }

  async readFile(path: string, query: { maxBytes: number }): Promise<FileContent> {
    const relative = assertRelative(path);
    const text = this.contents.get(relative);

    if (text === undefined) {
      throw new Error(`${relative} does not exist in this repository.`);
    }

    const trimmed = text.length > query.maxBytes ? text.slice(0, query.maxBytes) : text;
    return {
      path: relative,
      text: trimmed,
      bytes: Buffer.byteLength(text, "utf8"),
      truncated: trimmed.length !== text.length,
    };
  }

  async search(query: string, options: { limit: number }): Promise<SearchHit[]> {
    const needle = query.toLowerCase();
    const hits: SearchHit[] = [];

    for (const [path, text] of this.contents) {
      if (!isTextPath(path)) {
        continue;
      }
      const lines = text.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        if ((lines[index] ?? "").toLowerCase().includes(needle)) {
          hits.push({ path, line: index + 1, text: (lines[index] ?? "").trim().slice(0, 240) });
          if (hits.length >= options.limit) {
            return hits;
          }
        }
      }
    }

    return hits;
  }
}

export async function loadFixture(path: string): Promise<FixtureSource> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new Error(`Cannot read fixture ${path}: ${errorMessage(error)}`, {
      cause: error,
    });
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }

  const parsed = FixtureRepoSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`${path} is not a repo fixture:\n${issues}`);
  }

  return new FixtureSource(parsed.data);
}
