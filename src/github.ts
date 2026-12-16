import type { RepoRef } from "./repo.js";
import {
  matchesPattern,
  summarize,
  type FileContent,
  type ListQuery,
  type Overview,
  type RepoSource,
  type SearchHit,
  type TreeEntry,
} from "./source.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class GitHubError extends Error {
  override name = "GitHubError";

  constructor(
    message: string,
    readonly kind: "not_found" | "rate_limit" | "auth" | "network" | "http",
    readonly status: number,
  ) {
    super(message);
  }
}

export type GitHubClientOptions = {
  token?: string | undefined;
  baseUrl?: string;
  timeoutMs?: number;
  attempts?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function retryAfterMs(response: Response): number {
  const header = response.headers.get("retry-after");
  if (!header) {
    return 0;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds)) {
    return Math.min(30_000, Math.max(0, seconds * 1_000));
  }
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.min(30_000, Math.max(0, date - Date.now())) : 0;
}

const encodePath = (path: string) =>
  path
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");

export class GitHubClient {
  private readonly token: string | undefined;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly attempts: number;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: GitHubClientOptions = {}) {
    this.token = options.token;
    this.baseUrl = (options.baseUrl ?? "https://api.github.com").replace(/\/$/, "");
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.attempts = options.attempts ?? 3;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? defaultSleep;
  }

  get hasToken(): boolean {
    return this.token !== undefined;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "repo-doctor",
    };
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  async getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
    const url = `${this.baseUrl}${path}`;

    for (let attempt = 1; ; attempt += 1) {
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

      try {
        const response = await this.fetchImpl(url, {
          headers: this.headers(),
          signal: combined,
        });

        if (response.ok) {
          try {
            return (await response.json()) as T;
          } catch {
            throw new GitHubError(
              `GitHub answered ${path} with something that is not JSON.`,
              "http",
              response.status,
            );
          }
        }

        const status = response.status;
        const remaining = response.headers.get("x-ratelimit-remaining");

        if (status === 404) {
          throw new GitHubError(`GitHub has nothing at ${path} (404).`, "not_found", 404);
        }

        if (status === 401) {
          throw new GitHubError(
            "GitHub rejected the token (401). Check GITHUB_TOKEN.",
            "auth",
            401,
          );
        }

        if (remaining === "0") {
          const reset = response.headers.get("x-ratelimit-reset");
          const when = reset
            ? new Date(Number(reset) * 1000).toISOString()
            : "soon";
          throw new GitHubError(
            `GitHub's rate limit is used up until ${when}. Set GITHUB_TOKEN to raise it.`,
            "rate_limit",
            status,
          );
        }

        if (status === 429 || status === 403) {
          if (attempt < this.attempts) {
            await this.sleep(retryAfterMs(response) || this.backoffMs(attempt));
            continue;
          }
          throw new GitHubError(
            `GitHub kept refusing the request (${status}). Set GITHUB_TOKEN or wait.`,
            status === 429 ? "rate_limit" : "auth",
            status,
          );
        }

        if (status >= 500 && attempt < this.attempts) {
          await this.sleep(retryAfterMs(response) || this.backoffMs(attempt));
          continue;
        }

        throw new GitHubError(`GitHub answered ${status} for ${path}.`, "http", status);
      } catch (error) {
        if (error instanceof GitHubError) {
          throw error;
        }

        const abortedByCaller = signal?.aborted === true;
        if (abortedByCaller) {
          throw error;
        }

        if (attempt < this.attempts) {
          await this.sleep(this.backoffMs(attempt));
          continue;
        }

        const reason =
          timeout.aborted || (error as Error).name === "TimeoutError"
            ? `took longer than ${this.timeoutMs} ms`
            : (error as Error).message;
        throw new GitHubError(`Could not reach GitHub: ${reason}.`, "network", 0);
      }
    }
  }

  private backoffMs(attempt: number): number {
    return Math.min(4_000, 400 * 2 ** (attempt - 1));
  }
}

type GitHubRepo = {
  default_branch?: string;
  description?: string | null;
  stargazers_count?: number;
};

type GitHubTree = {
  truncated?: boolean;
  tree?: { path?: string; type?: string; size?: number }[];
};

type GitHubContent = {
  type?: string;
  encoding?: string;
  content?: string;
  size?: number;
};

type GitHubSearch = {
  items?: { path?: string; text_matches?: { fragment?: string }[] }[];
};

export class GitHubSource implements RepoSource {
  private readonly client: GitHubClient;
  private cachedOverview: Promise<Overview> | null = null;

  constructor(
    readonly ref: RepoRef,
    client: GitHubClient,
  ) {
    this.client = client;
  }

  private get slug(): string {
    return `${this.ref.owner}/${this.ref.name}`;
  }

  overview(): Promise<Overview> {
    this.cachedOverview ??= this.buildOverview();
    return this.cachedOverview;
  }

  private async buildOverview(): Promise<Overview> {
    const repo = await this.client.getJson<GitHubRepo>(`/repos/${this.slug}`);
    const branch = repo.default_branch ?? "main";
    const tree = await this.client.getJson<GitHubTree>(
      `/repos/${this.slug}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    );

    const files: TreeEntry[] = (tree.tree ?? [])
      .filter((entry) => entry.path && (entry.type === "blob" || entry.type === "tree"))
      .map((entry) => ({
        path: entry.path as string,
        type: entry.type as "blob" | "tree",
        size: typeof entry.size === "number" ? entry.size : 0,
      }));

    return {
      ref: this.ref,
      url: `https://github.com/${this.slug}`,
      description: repo.description ?? null,
      stars: repo.stargazers_count ?? 0,
      defaultBranch: branch,
      files,
      facts: summarize(files),
      treeTruncated: tree.truncated === true,
    };
  }

  async listFiles(query: ListQuery): Promise<TreeEntry[]> {
    const { files } = await this.overview();
    const prefix = query.prefix?.replace(/^\/+/, "");

    return files
      .filter((entry) => entry.type === "blob")
      .filter((entry) => (prefix ? entry.path.startsWith(prefix) : true))
      .filter((entry) => (query.pattern ? matchesPattern(entry.path, query.pattern) : true))
      .slice(0, query.limit);
  }

  async readFile(path: string, query: { maxBytes: number }): Promise<FileContent> {
    const { defaultBranch } = await this.overview();
    const content = await this.client.getJson<GitHubContent>(
      `/repos/${this.slug}/contents/${encodePath(path)}?ref=${encodeURIComponent(defaultBranch)}`,
    );

    if (content.type === "dir") {
      throw new GitHubError(`${path} is a directory; list_files finds files.`, "http", 400);
    }

    if (content.encoding !== "base64" || typeof content.content !== "string") {
      throw new GitHubError(
        `${path} is too large to read through the GitHub API (${content.size ?? "unknown"} bytes).`,
        "http",
        413,
      );
    }

    const text = Buffer.from(content.content, "base64").toString("utf8");
    const truncated = text.length > query.maxBytes;

    return {
      path,
      text: truncated ? text.slice(0, query.maxBytes) : text,
      bytes: Buffer.byteLength(text, "utf8"),
      truncated,
    };
  }

  async search(query: string, options: { limit: number }): Promise<SearchHit[]> {
    if (!this.client.hasToken) {
      throw new GitHubError(
        "Code search needs GITHUB_TOKEN; without one, read the files you suspect instead.",
        "auth",
        401,
      );
    }

    const search = await this.client.getJson<GitHubSearch>(
      `/search/code?q=${encodeURIComponent(`${query} repo:${this.slug}`)}&per_page=${Math.min(
        options.limit,
        50,
      )}`,
    );

    return (search.items ?? [])
      .filter((item) => typeof item.path === "string")
      .slice(0, options.limit)
      .map((item) => ({
        path: item.path as string,
        line: 0,
        text: (item.text_matches?.[0]?.fragment ?? "").replace(/\s+/g, " ").slice(0, 240),
      }));
  }
}
