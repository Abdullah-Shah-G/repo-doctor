import { z } from "zod";
import type { ToolDefinition } from "./llm.js";
import { isTextPath, type Overview, type RepoSource } from "./source.js";

export type ToolContext = {
  source: RepoSource;
  overview: Overview;
  maxBytes: number;
};

export type ToolOutcome =
  | { ok: true; data: unknown }
  | { ok: false; error: string };

/**
 * Optional free-text argument. Some OpenAI-compatible providers (notably Groq
 * with gpt-oss models) validate generated tool calls against our JSON schema on
 * the server and reject `""` when minLength is 1. Accept blank/nullish values
 * here and treat them as "omitted" so the call reaches the tool instead.
 */
const optionalText = (max: number) =>
  z
    .string()
    .max(max)
    .nullable()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim();
      return trimmed ? trimmed : undefined;
    });

const ListFilesArgs = z
  .object({
    prefix: optionalText(200),
    pattern: optionalText(120),
    limit: z.number().int().min(1).max(200).default(50),
  })
  .strict();

const ReadFileArgs = z
  .object({
    path: z.string().min(1).max(300),
    startLine: z.number().int().min(1).max(1_000_000).optional(),
    endLine: z.number().int().min(1).max(1_000_000).optional(),
  })
  .strict();

const SearchArgs = z
  .object({
    query: z.string().min(2).max(120),
    limit: z.number().int().min(1).max(60).default(20),
  })
  .strict();

const ScanSecretsArgs = z
  .object({
    limit: z.number().int().min(1).max(100).default(30),
    prefix: optionalText(200),
  })
  .strict();

const ListDependenciesArgs = z
  .object({
    path: optionalText(300),
  })
  .strict();

type Spec = {
  name: string;
  description: string;
  schema: z.ZodType;
  run: (args: unknown, context: ToolContext) => Promise<ToolOutcome>;
};

function defineTool<T extends z.ZodType>(config: {
  name: string;
  description: string;
  schema: T;
  run: (args: z.infer<T>, context: ToolContext) => Promise<ToolOutcome>;
}): Spec {
  return {
    name: config.name,
    description: config.description,
    schema: config.schema,
    run: (args, context) => config.run(args as z.infer<T>, context),
  };
}

const SPECS: Spec[] = [
  defineTool({
    name: "list_files",
    description:
      "List file paths in the repository, optionally filtered by a directory prefix or a shell-style glob (* and ?). Returns paths and byte sizes. Directories are not listed.",
    schema: ListFilesArgs,
    async run(args, context) {
      const files = await context.source.listFiles({
        prefix: args.prefix,
        pattern: args.pattern,
        limit: args.limit,
      });
      return {
        ok: true,
        data: {
          returned: files.length,
          truncated: files.length >= args.limit,
          limit: args.limit,
          files: files.map((file) => ({ path: file.path, bytes: file.size })),
        },
      };
    },
  }),
  defineTool({
    name: "read_file",
    description:
      "Read a text file with line numbers. Use startLine and endLine for a slice (at most 80 lines per call). Quotes in your report must come from what this returned; paths must be exact.",
    schema: ReadFileArgs,
    async run(args, context) {
      const file = await context.source.readFile(args.path, {
        maxBytes: context.maxBytes,
      });
      const lines = file.text.split(/\r?\n/);
      const totalLines = lines.length;
      const start = args.startLine ?? 1;
      const MAX_READ_LINES = 80;
      const requestedEnd = args.endLine ?? Math.min(totalLines, start + MAX_READ_LINES - 1);
      const end = Math.min(requestedEnd, totalLines, start + MAX_READ_LINES - 1);

      if (start > totalLines) {
        return {
          ok: false,
          error: `${args.path} has ${totalLines} lines, so line ${start} does not exist.`,
        };
      }
      if (end < start) {
        return { ok: false, error: "endLine must be greater than or equal to startLine." };
      }

      const width = String(end).length;
      const numberedText = lines
        .slice(start - 1, end)
        .map(
          (line, index) =>
            `${String(start + index).padStart(width)}| ${redactSecrets(line)}`,
        )
        .join("\n");

      return {
        ok: true,
        data: {
          path: file.path,
          bytes: file.bytes,
          totalLines,
          startLine: start,
          endLine: end,
          truncated: file.truncated || end < totalLines,
          numberedText,
        },
      };
    },
  }),
  defineTool({
    name: "search_code",
    description:
      "Search file contents for a literal string (case-insensitive) and return matching paths, line numbers and line text. On GitHub this needs GITHUB_TOKEN; without one it fails, so use list_files + read_file instead.",
    schema: SearchArgs,
    async run(args, context) {
      const hits = await context.source.search(args.query, { limit: args.limit });
      return {
        ok: true,
        data: {
          query: args.query,
          returned: hits.length,
          truncated: hits.length >= args.limit,
          hits: hits.map((hit) => ({ ...hit, text: redactSecrets(hit.text) })),
        },
      };
    },
  }),
  defineTool({
    name: "scan_secrets",
    description:
      "Scan up to `limit` text files for credential patterns (GitHub, OpenAI, AWS, Google, Slack, private keys and `secret/token/password = value`). Values are masked in the result. Starts with dotfiles such as .env.",
    schema: ScanSecretsArgs,
    async run(args, context) {
      return scanSecrets(args, context);
    },
  }),
  defineTool({
    name: "list_dependencies",
    description:
      "Parse a package.json, requirements.txt, go.mod or Cargo.toml and return every dependency with its version spec, flagging loose specs such as * or latest. Omit path to use the repository's manifest.",
    schema: ListDependenciesArgs,
    async run(args, context) {
      return listDependencies(args, context);
    },
  }),
];

const TOOL_JSON_SCHEMAS = new Map<string, Record<string, unknown>>();

function jsonSchemaFor(name: string, schema: z.ZodType): Record<string, unknown> {
  const cached = TOOL_JSON_SCHEMAS.get(name);
  if (cached) {
    return cached;
  }

  const generated = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  delete generated.$schema;
  TOOL_JSON_SCHEMAS.set(name, generated);
  return generated;
}

export function toolDefinitions(): ToolDefinition[] {
  return SPECS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: jsonSchemaFor(spec.name, spec.schema),
  }));
}

export async function runTool(
  name: string,
  rawArguments: unknown,
  context: ToolContext,
): Promise<ToolOutcome> {
  const spec = SPECS.find((candidate) => candidate.name === name);
  if (!spec) {
    return {
      ok: false,
      error: `There is no tool named "${name}". Available: ${SPECS.map((s) => s.name).join(", ")}.`,
    };
  }

  const parsed = spec.schema.safeParse(rawArguments);
  if (!parsed.success) {
    return {
      ok: false,
      error: `Arguments for ${name} are invalid: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"} ${issue.message}`)
        .join("; ")}`,
    };
  }

  try {
    return await spec.run(parsed.data, context);
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

const SECRET_PATTERNS: { kind: string; source: string; group: number }[] = [
  { kind: "github-token", source: "\\b(?:gh[pousr]_[A-Za-z0-9]{20,255})\\b", group: 0 },
  {
    kind: "api-key",
    source: "\\bsk[_-](?:proj[-_]|test[-_]|live[-_])?[A-Za-z0-9_-]{20,255}\\b",
    group: 0,
  },
  { kind: "aws-access-key", source: "\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b", group: 0 },
  { kind: "google-api-key", source: "\\bAIza[0-9A-Za-z_-]{35}\\b", group: 0 },
  { kind: "slack-token", source: "\\bxox[baprs]-[0-9A-Za-z-]{10,}\\b", group: 0 },
  {
    kind: "private-key",
    source: "-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----",
    group: 0,
  },
  {
    kind: "assigned-secret",
    source:
      "(?<![A-Za-z0-9])(?:api[_-]?key|secret|token|password|passwd|pwd)(?![A-Za-z0-9])\\s*[:=]\\s*[\"']?([A-Za-z0-9_\\-+/=!@#$%^&*.]{8,})",
    group: 1,
  },
];

const PLACEHOLDER =
  /^(?:process\.env|os\.environ|env\.|\$|<|your[_-]?|example|placeholder|changeme|change[_-]?me|todo|fake|dummy|redacted|none|null|true|false|undefined|xxx)/i;

const SKIP_SECRET_FILES =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|.*\.min\.(?:js|css)|.*\.map)$/i;

function maskSecret(value: string): string {
  if (value.length <= 8) {
    return "***";
  }
  return `${value.slice(0, 4)}***${value.slice(-4)}`;
}

/**
 * Mask credential-like values in any text returned to the model. scan_secrets
 * already masks its hits, but read_file and search_code would otherwise hand
 * the raw .env or hardcoded token to the model and let it echo it in a report.
 */
function redactSecrets(line: string): string {
  let redacted = line;
  for (const pattern of SECRET_PATTERNS) {
    const regex = new RegExp(pattern.source, "gi");
    if (pattern.group === 0) {
      redacted = redacted.replace(regex, (match) => maskSecret(match));
      continue;
    }
    redacted = redacted.replace(
      regex,
      (match: string, value: string, offset: number, whole: string) => {
        if (!value || PLACEHOLDER.test(value)) {
          return match;
        }
        if (value.includes(".")) {
          const start = offset + match.lastIndexOf(value);
          const quoted = `"'`.includes(whole[start - 1] ?? "");
          if (!quoted) {
            return match;
          }
        }
        return match.replace(value, maskSecret(value));
      },
    );
  }
  return redacted;
}

async function scanSecrets(
  args: { limit: number; prefix?: string },
  context: ToolContext,
): Promise<ToolOutcome> {
  const prefix = args.prefix?.replace(/^\/+/, "").replace(/\/+$/, "");
  const candidates = context.overview.files
    .filter((entry) => entry.type === "blob")
    .filter((entry) => isTextPath(entry.path) && !SKIP_SECRET_FILES.test(entry.path))
    .filter((entry) => entry.size <= 300_000)
    .filter((entry) =>
      prefix ? entry.path === prefix || entry.path.startsWith(`${prefix}/`) : true,
    )
    .sort((a, b) => a.path.localeCompare(b.path));

  const selected = candidates.slice(0, args.limit);
  const hits: {
    path: string;
    line: number;
    kind: string;
    preview: string;
  }[] = [];
  const failures: string[] = [];
  let scanned = 0;

  for (const file of selected) {
    let text: string;
    try {
      const content = await context.source.readFile(file.path, { maxBytes: 200_000 });
      text = content.text;
    } catch (error) {
      failures.push(`${file.path}: ${(error as Error).message}`);
      continue;
    }

    scanned += 1;
    const lines = text.split(/\r?\n/);
    const specificLines = new Set<number>();

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (!line.trim()) {
        continue;
      }

      for (const pattern of SECRET_PATTERNS) {
        const regex = new RegExp(pattern.source, "gi");
        for (const match of line.matchAll(regex)) {
          const value = match[pattern.group];
          if (!value) {
            continue;
          }
          if (pattern.kind === "assigned-secret") {
            if (PLACEHOLDER.test(value)) {
              continue;
            }
            const after = line[(match.index ?? 0) + match[0].length] ?? "";
            if (after && "([{".includes(after)) {
              continue;
            }
            const start = (match.index ?? 0) + match[0].length - value.length;
            const quoted = /["']/.test(line[start - 1] ?? "");
            if (!quoted && value.includes(".")) {
              continue;
            }
          }

          const kind = pattern.kind;
          const key = `${file.path}:${index + 1}:${kind}`;
          if (hits.some((hit) => `${hit.path}:${hit.line}:${hit.kind}` === key)) {
            continue;
          }

          if (kind !== "assigned-secret") {
            specificLines.add(index + 1);
          } else if (specificLines.has(index + 1)) {
            continue;
          }

          const masked = maskSecret(value);
          hits.push({
            path: file.path,
            line: index + 1,
            kind,
            preview: line.replace(value, masked).trim().slice(0, 200),
          });

          if (hits.length >= 100) {
            break;
          }
        }
        if (hits.length >= 100) {
          break;
        }
      }
      if (hits.length >= 100) {
        break;
      }
    }
  }

  return {
    ok: true,
    data: {
      scannedFiles: scanned,
      skippedFiles: Math.max(0, candidates.length - selected.length),
      hitLimitReached: hits.length >= 100,
      ...(failures.length > 0 ? { failures: failures.slice(0, 5) } : {}),
      hits,
    },
  };
}

type Dependency = {
  name: string;
  spec: string;
  section: string;
  unpinned: boolean;
};

const LOOSE_SPEC =
  /^(?:latest|x|\*|file:|link:|portal:|workspace:|git\+|github:|https?:)/i;

function isLoose(spec: string): boolean {
  const trimmed = spec.trim();
  return !trimmed || LOOSE_SPEC.test(trimmed) || trimmed.includes("://");
}

function parsePackageJson(text: string): {
  dependencies: Dependency[];
  scripts: string[];
} {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`package.json is not valid JSON: ${(error as Error).message}`, {
      cause: error,
    });
  }

  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new Error("package.json is not an object.");
  }

  const manifest = json as Record<string, unknown>;
  const dependencies: Dependency[] = [];

  for (const section of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    const block = manifest[section];
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      continue;
    }
    for (const [name, value] of Object.entries(block as Record<string, unknown>)) {
      const spec =
        typeof value === "string" ? value : JSON.stringify(value);
      dependencies.push({
        name,
        spec,
        section,
        unpinned: isLoose(spec),
      });
    }
  }

  const scripts =
    manifest.scripts && typeof manifest.scripts === "object" && !Array.isArray(manifest.scripts)
      ? Object.keys(manifest.scripts as Record<string, unknown>)
      : [];

  return { dependencies, scripts };
}

function parseRequirements(text: string): Dependency[] {
  const dependencies: Dependency[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line || line.startsWith("-") || line.includes("://")) {
      continue;
    }

    const match = /^([A-Za-z0-9_.\-[\]]+)\s*(===|==|~=|>=|<=|!=|>|<)?\s*(.*)$/.exec(line);
    if (!match || !match[1]) {
      continue;
    }

    const operator = match[2] ?? "";
    const version = (match[3] ?? "").trim();
    const spec = `${operator}${version}`.trim();
    dependencies.push({
      name: match[1],
      spec: spec || "(any)",
      section: "requirements",
      unpinned: operator === "" || version === "",
    });
  }

  return dependencies;
}

function parseGoMod(text: string): Dependency[] {
  const dependencies: Dependency[] = [];
  let insideRequire = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (!line) {
      continue;
    }

    if (/^require\s*\($/.test(line)) {
      insideRequire = true;
      continue;
    }
    if (insideRequire && line === ")") {
      insideRequire = false;
      continue;
    }

    const match = insideRequire
      ? /^([\w.\-/]+)\s+(v[\w.\-+]+)/.exec(line)
      : /^require\s+([\w.\-/]+)\s+(v[\w.\-+]+)/.exec(line);

    if (match?.[1] && match[2]) {
      dependencies.push({
        name: match[1],
        spec: match[2],
        section: "require",
        unpinned: false,
      });
    }
  }

  return dependencies;
}

function parseCargoToml(text: string): Dependency[] {
  const dependencies: Dependency[] = [];
  let section = "";

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) {
      continue;
    }

    const heading = /^\[([^\]]+)\]$/.exec(line);
    if (heading?.[1]) {
      section = heading[1].trim();
      continue;
    }

    if (!/(^|\.)(dependencies|dev-dependencies|build-dependencies)$/.test(section)) {
      continue;
    }

    const assign = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!assign?.[1] || !assign[2]) {
      continue;
    }

    const value = assign[2].trim();
    let spec = value.replace(/^["']|["']$/g, "");
    if (value.startsWith("{")) {
      spec = /version\s*=\s*"([^"]+)"/.exec(value)?.[1] ?? "(unspecified)";
    }
    if (spec === "(unspecified)" || spec === "*" || spec === "") {
      spec = spec || "(unspecified)";
    }

    dependencies.push({
      name: assign[1],
      spec,
      section,
      unpinned: spec === "(unspecified)" || spec === "*" || spec === "",
    });
  }

  return dependencies;
}

async function listDependencies(
  args: { path?: string },
  context: ToolContext,
): Promise<ToolOutcome> {
  const path = args.path ?? context.overview.facts.manifest;
  if (!path) {
    return {
      ok: false,
      error:
        "No manifest was found in the tree. Pass path to a package.json, requirements.txt, go.mod or Cargo.toml.",
    };
  }

  const content = await context.source.readFile(path, { maxBytes: 200_000 });
  const name = path.slice(path.lastIndexOf("/") + 1);

  let ecosystem: string;
  let dependencies: Dependency[];
  let scripts: string[] | undefined;

  if (name === "package.json") {
    ecosystem = "npm";
    const parsed = parsePackageJson(content.text);
    dependencies = parsed.dependencies;
    scripts = parsed.scripts;
  } else if (/^requirements.*\.txt$/i.test(name) || name === "requirements.txt") {
    ecosystem = "pip";
    dependencies = parseRequirements(content.text);
  } else if (name === "go.mod") {
    ecosystem = "go";
    dependencies = parseGoMod(content.text);
  } else if (name === "Cargo.toml") {
    ecosystem = "cargo";
    dependencies = parseCargoToml(content.text);
  } else {
    return {
      ok: false,
      error: `I cannot parse ${path}. I understand package.json, requirements*.txt, go.mod and Cargo.toml.`,
    };
  }

  const sorted = [...dependencies].sort((a, b) => a.name.localeCompare(b.name));
  const unpinned = sorted.filter((dependency) => dependency.unpinned);

  return {
    ok: true,
    data: {
      path,
      ecosystem,
      count: sorted.length,
      unpinnedCount: unpinned.length,
      ...(scripts ? { scripts, hasTestScript: scripts.includes("test") } : {}),
      truncated: sorted.length > 120,
      dependencies: sorted.slice(0, 120),
    },
  };
}
