import { z } from "zod";
import { RepoRefSchema, type RepoRef } from "./repo.js";

export const FixtureRepoSchema = z.object({
  ref: RepoRefSchema.optional(),
  description: z.string().max(500).nullable().optional(),
  files: z.record(z.string().min(1), z.string()).refine(
    (files) => Object.keys(files).length > 0,
    "a fixture needs at least one file",
  ),
});

export type TreeEntry = { path: string; type: "blob" | "tree"; size: number };

export type FileContent = {
  path: string;
  text: string;
  bytes: number;
  truncated: boolean;
};

export type SearchHit = { path: string; line: number; text: string };

export type Facts = {
  fileCount: number;
  totalBytes: number;
  languages: { language: string; files: number }[];
  topLevel: string[];
  manifest: string | null;
  lockfile: string | null;
  hasReadme: boolean;
  hasLicense: boolean;
  hasCi: boolean;
  hasTests: boolean;
  hasDockerfile: boolean;
  hasEnvFile: boolean;
};

export type Overview = {
  ref: RepoRef;
  url: string;
  description: string | null;
  stars: number;
  defaultBranch: string;
  files: TreeEntry[];
  facts: Facts;
  treeTruncated: boolean;
};

export type ListQuery = { prefix?: string | undefined; pattern?: string | undefined; limit: number };
export type ReadQuery = { maxBytes: number };

/** Where a repository comes from: the GitHub API, or a recorded fixture. */
export interface RepoSource {
  readonly ref: RepoRef;
  overview(): Promise<Overview>;
  listFiles(query: ListQuery): Promise<TreeEntry[]>;
  readFile(path: string, query: ReadQuery): Promise<FileContent>;
  search(query: string, options: { limit: number }): Promise<SearchHit[]>;
}

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".py": "Python",
  ".go": "Go",
  ".rs": "Rust",
  ".rb": "Ruby",
  ".java": "Java",
  ".kt": "Kotlin",
  ".php": "PHP",
  ".cs": "C#",
  ".swift": "Swift",
  ".sql": "SQL",
  ".sh": "Shell",
};

const MANIFESTS = ["package.json", "pyproject.toml", "requirements.txt", "go.mod", "Cargo.toml", "Gemfile", "composer.json"];
const LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "poetry.lock", "Pipfile.lock", "go.sum", "Cargo.lock"];

export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
}

export const TEXT_EXTENSIONS = new Set([
  ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".json", ".md", ".mdx",
  ".txt", ".yml", ".yaml", ".toml", ".ini", ".cfg", ".conf", ".env", ".py",
  ".rb", ".go", ".rs", ".java", ".kt", ".php", ".cs", ".swift", ".sql", ".sh",
  ".bash", ".zsh", ".ps1", ".html", ".css", ".scss", ".vue", ".svelte", ".xml",
]);

/** Whether a path is worth reading as text rather than treating as binary. */
export function isTextPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (/^\.env(\.|$)/.test(name) || /^(dockerfile|makefile|procfile)$/i.test(name)) {
    return true;
  }
  return TEXT_EXTENSIONS.has(extensionOf(path));
}

/** Deterministic facts, so the model does not have to spend steps discovering them. */
export function summarize(files: TreeEntry[]): Facts {
  const blobs = files.filter((file) => file.type === "blob");
  const paths = blobs.map((file) => file.path);
  const baseNames = new Map(paths.map((path) => [path, path.slice(path.lastIndexOf("/") + 1)]));

  const languages = new Map<string, number>();
  for (const path of paths) {
    const language = LANGUAGE_BY_EXTENSION[extensionOf(path)];
    if (language) {
      languages.set(language, (languages.get(language) ?? 0) + 1);
    }
  }

  const topLevel = [
    ...new Set(paths.map((path) => path.split("/")[0] ?? path).filter(Boolean)),
  ].sort();

  const findAtRoot = (candidates: string[]) =>
    paths.find((path) => candidates.includes(baseNames.get(path) ?? "")) ?? null;

  return {
    fileCount: blobs.length,
    totalBytes: blobs.reduce((sum, file) => sum + file.size, 0),
    languages: [...languages.entries()]
      .map(([language, count]) => ({ language, files: count }))
      .sort((a, b) => b.files - a.files)
      .slice(0, 5),
    topLevel,
    manifest: findAtRoot(MANIFESTS),
    lockfile: findAtRoot(LOCKFILES),
    hasReadme: paths.some((path) => /^readme(\.[a-z]+)?$/i.test(path)),
    hasLicense: paths.some((path) => /^licen[cs]e(\.[a-z]+)?$/i.test(path)),
    hasCi: paths.some((path) => /^\.github\/workflows\/.+\.ya?ml$/i.test(path)),
    hasTests: paths.some((path) => /(^|\/)(tests?|__tests__)\//.test(path) || /\.(test|spec)\.[a-z]+$/.test(path)),
    hasDockerfile: paths.some((path) => /(^|\/)dockerfile$/i.test(path) || /(^|\/)docker-compose\.ya?ml$/i.test(path)),
    hasEnvFile: paths.some((path) => /(^|\/)\.env(\.|$)/.test(path)),
  };
}

/** Applies a `*`/`?`/`**` glob to a path. A pattern without a slash matches the file name. */
export function matchesPattern(path: string, pattern: string): boolean {
  const target = pattern.includes("/") ? path : path.slice(path.lastIndexOf("/") + 1);
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0000")
    .replace(/\*\*/g, "\u0001")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replaceAll("\u0000", "(?:.*/)?")
    .replaceAll("\u0001", ".*");
  return new RegExp(`^${source}$`, "i").test(target);
}
