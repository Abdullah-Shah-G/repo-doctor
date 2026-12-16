import { z } from "zod";

const segment = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/, "use letters, digits, dots, dashes or underscores");

/** owner/name for a GitHub repository. */
export const RepoRefSchema = z.object({ owner: segment, name: segment });
export type RepoRef = z.infer<typeof RepoRefSchema>;

export function repoUrl(ref: RepoRef): string {
  return `https://github.com/${ref.owner}/${ref.name}`;
}

function fromPath(pathname: string): RepoRef | null {
  const parts = pathname.replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length < 2) {
    return null;
  }

  const [owner, rawName] = parts;
  const name = rawName?.replace(/\.git$/i, "");
  const parsed = RepoRefSchema.safeParse({ owner, name });

  return parsed.success ? parsed.data : null;
}

/**
 * Accepts `owner/name`, `github.com/owner/name`, `https://github.com/owner/name`
 * (with or without `.git`, extra path segments or a trailing slash).
 */
export function parseRepoRef(input: string): RepoRef {
  const raw = input.trim();

  if (!raw) {
    throw new Error("Give me a repository: owner/name or a GitHub URL.");
  }

  if (/^[a-z]+:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error(`That is not a URL I can read: ${raw}`);
    }

    if (!/(^|\.)github\.com$/i.test(url.hostname)) {
      throw new Error(`Only github.com repositories are supported, not ${url.hostname}.`);
    }

    const ref = fromPath(url.pathname);
    if (!ref) {
      throw new Error(`That URL does not name a repository: ${raw}`);
    }
    return ref;
  }

  // Bare host without a scheme, e.g. github.com/owner/name.
  const withoutHost = raw.replace(/^github\.com\//i, "");
  const ref = withoutHost.includes("/") ? fromPath(withoutHost) : null;

  if (!ref) {
    throw new Error(`Expected owner/name or a GitHub URL, got "${raw}".`);
  }

  return ref;
}
