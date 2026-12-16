#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { AgentEvent } from "./agent.js";
import { ConfigError, loadConfig, type PartialConfig } from "./config.js";
import { GitHubError } from "./github.js";
import { analyzeRepository, type SourceRequest } from "./index.js";
import { ProviderError } from "./llm.js";
import { ReportError, meetsThreshold, type Severity } from "./report.js";
import { renderReport, type ReportFormat } from "./render.js";
import type { Overview } from "./source.js";
import { VERSION } from "./version.js";

export type CliIo = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
};

const USAGE = `repo-doctor ${VERSION} - a prioritized refactor, security and dependency report for a GitHub repository.

Usage:
  repo-doctor <owner/name | github-url> [options]
  repo-doctor --local <directory> [options]
  repo-doctor --fixture <repo.json> [options]

Source:
  --local <dir>            analyze a directory on this machine
  --fixture <file>         analyze an in-memory repository from JSON
  --config <file>          config file (default: repo-doctor.config.json)

Model:
  --model <id>             model to use (default: openai/gpt-oss-120b)
  --fallback-model <id>    used when the first model fails
  --base-url <url>         OpenAI-compatible endpoint
  --max-steps <n>          model turns before forcing the final report (default 8)
  --timeout-ms <n>         timeout per model request (default 45000)

Offline:
  --replay <file>          replay a recorded transcript instead of calling a model
  --record <file>          save this live run as a transcript for --replay

Output:
  --format <pretty|json|markdown>   default: pretty
  --out <file>             write the report to a file instead of stdout
  --no-color               disable ANSI colors
  --fail-on <severity>     exit 3 if a finding at or above this severity exists
  --quiet                  no progress lines on stderr
  --verbose                show tool arguments
  -h, --help               show this help
  -v, --version            show the version

Environment:
  REPO_DOCTOR_API_KEY, GROQ_API_KEY or OPENAI_API_KEY   model key (required live)
  GITHUB_TOKEN                                          raises GitHub's rate limit and enables search_code
  REPO_DOCTOR_BASE_URL, REPO_DOCTOR_MODEL, REPO_DOCTOR_FALLBACK_MODEL
  REPO_DOCTOR_MAX_STEPS, REPO_DOCTOR_TIMEOUT_MS

Exit codes: 0 report written, 1 analysis failed, 2 bad usage or config, 3 --fail-on hit.

Examples:
  repo-doctor Abdullah-Shah-G/recall
  repo-doctor --local demo/example-repo --replay test/fixtures/transcript.json
  repo-doctor owner/name --format markdown --out report.md --fail-on high
`;

class UsageError extends Error {
  override name = "UsageError";
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function positiveInt(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new UsageError(`${flag} needs a positive whole number, got "${value}".`);
  }
  return parsed;
}

function parseEventLine(event: AgentEvent, verbose: boolean): string | null {
  if (event.type === "model") {
    return `model turn ${event.step}`;
  }

  if (event.type === "fallback") {
    return `falling back to ${event.to} after ${event.from} failed: ${event.reason}`;
  }

  if (event.type === "repair") {
    return `report invalid (repair ${event.attempt}); ${event.issues[0] ?? "schema mismatch"}`;
  }

  const args = verbose ? ` ${JSON.stringify(event.entry.arguments)}` : "";
  return `  -> ${event.entry.name}${args} ... ${event.entry.summary} (${event.entry.durationMs} ms)`;
}

function overviewLine(overview: Overview): string {
  const languages =
    overview.facts.languages
      .slice(0, 3)
      .map((entry) => `${entry.language} ${entry.files}`)
      .join(", ") || "no recognized language";

  return `repo-doctor: ${overview.facts.fileCount} files (${languages})${
    overview.treeTruncated ? " [tree truncated]" : ""
  }`;
}

function explainError(error: unknown): string[] {
  if (error instanceof UsageError || error instanceof ConfigError) {
    return [error.message];
  }

  if (error instanceof ProviderError) {
    const suffix: Record<string, string[]> = {
      missing_key: [
        "Set REPO_DOCTOR_API_KEY (or GROQ_API_KEY), or add \"apiKey\" to repo-doctor.config.json.",
        "For a run without a key: --local demo/example-repo --replay test/fixtures/transcript.json",
      ],
      auth: ["Check the key, or mint a new one in the provider's console."],
      rate_limit: ["Wait a moment, or use another key/model."],
      network: ["Check the network and the base URL."],
      timeout: ["Raise --timeout-ms, or use a smaller model."],
      model: ["Pass a model your key can use with --model, or set a --fallback-model."],
      tool_call: [
        "The model generated an invalid tool call; it is retried, then the fallback model is tried.",
        "If this repeats, use another --model that handles tools well.",
      ],
      too_large: [
        "One request exceeded the provider's rate or context limit.",
        "Raise your provider tier, use a model/endpoint with a larger limit, or pass a smaller --max-steps.",
      ],
      bad_response: ["The endpoint may not be OpenAI-compatible; check --base-url."],
      provider: ["The provider failed; retry, or set --fallback-model."],
    };
    return [error.message, ...(suffix[error.code] ?? [])];
  }

  if (error instanceof GitHubError) {
    const hint: Record<string, string[]> = {
      not_found: [
        "Check the URL. Private repositories need GITHUB_TOKEN with access to them.",
      ],
      rate_limit: ["Set GITHUB_TOKEN to raise the limit from 60 requests an hour."],
      auth: ["The GitHub token was rejected; check GITHUB_TOKEN."],
      network: ["Check the network and try again."],
    };
    return [error.message, ...(hint[error.kind] ?? [])];
  }

  if (error instanceof ReportError) {
    return [error.message, ...error.issues.map((issue) => `- ${issue}`)];
  }

  return [(error as Error).message || String(error)];
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const env = io.env ?? process.env;

  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];

  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        config: { type: "string" },
        local: { type: "string" },
        fixture: { type: "string" },
        replay: { type: "string" },
        record: { type: "string" },
        format: { type: "string" },
        out: { type: "string" },
        "no-color": { type: "boolean" },
        "fail-on": { type: "string" },
        model: { type: "string" },
        "fallback-model": { type: "string" },
        "base-url": { type: "string" },
        "max-steps": { type: "string" },
        "timeout-ms": { type: "string" },
        quiet: { type: "boolean", short: "q" },
        verbose: { type: "boolean" },
      },
    });
    values = parsed.values as Record<string, string | boolean | undefined>;
    positionals = parsed.positionals;
  } catch (error) {
    io.stderr(`repo-doctor: ${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }

  if (values.help) {
    io.stdout(USAGE);
    return 0;
  }

  if (values.version) {
    io.stdout(`${VERSION}\n`);
    return 0;
  }

  const quiet = values.quiet === true;
  const verbose = values.verbose === true;

  try {
    const local = asString(values.local);
    const fixture = asString(values.fixture);
    const replay = asString(values.replay);
    const record = asString(values.record);
    const out = asString(values.out);
    const format = (asString(values.format) ?? "pretty") as ReportFormat;
    const failOn = asString(values["fail-on"]) as Severity | undefined;

    if (!["pretty", "json", "markdown"].includes(format)) {
      throw new UsageError(`--format must be pretty, json or markdown, got "${format}".`);
    }

    if (failOn && !["critical", "high", "medium", "low"].includes(failOn)) {
      throw new UsageError(`--fail-on must be critical, high, medium or low, got "${failOn}".`);
    }

    if (replay && record) {
      throw new UsageError("--replay and --record cannot be used together.");
    }

    if (positionals.length > 1) {
      throw new UsageError("Give me one repository, not several.");
    }

    const sourceCount = [local, fixture, positionals[0]].filter(Boolean).length;
    if (sourceCount === 0) {
      throw new UsageError("Give me a repository, or use --local <dir> / --fixture <file>.");
    }
    if (sourceCount > 1) {
      throw new UsageError("Give me one source: a repo URL, --local, or --fixture.");
    }

    const flags: PartialConfig = {};
    const model = asString(values.model);
    const fallbackModel = asString(values["fallback-model"]);
    const baseUrl = asString(values["base-url"]);

    if (model) flags.model = model;
    if (fallbackModel) flags.fallbackModel = fallbackModel;
    if (baseUrl) flags.baseUrl = baseUrl;

    if (values["max-steps"] !== undefined) {
      flags.maxSteps = positiveInt(asString(values["max-steps"]), "--max-steps");
    }
    if (values["timeout-ms"] !== undefined) {
      flags.requestTimeoutMs = positiveInt(
        asString(values["timeout-ms"]),
        "--timeout-ms",
      );
    }

    const write = (line: string) => {
      if (!quiet) {
        io.stderr(`${line}\n`);
      }
    };

    const config = await loadConfig({
      file: asString(values.config),
      env,
      flags,
    });

    if (!replay && !config.apiKey) {
      io.stderr(
        [
          "repo-doctor: no API key. Live analysis needs one.",
          "  Set REPO_DOCTOR_API_KEY (or GROQ_API_KEY), or add \"apiKey\" to repo-doctor.config.json.",
          "  For an offline run: repo-doctor --local demo/example-repo --replay test/fixtures/transcript.json",
          "",
        ].join("\n"),
      );
      return 2;
    }

    const request: SourceRequest =
      local !== undefined
        ? { kind: "local", directory: local }
        : fixture !== undefined
          ? { kind: "fixture", path: fixture }
          : { kind: "github", repo: positionals[0] ?? "" };

    write(
      `repo-doctor: analyzing ${local ?? fixture ?? (positionals[0] ?? "")}`,
    );

    const result = await analyzeRepository({
      source: request,
      config,
      replay,
      record,
      onOverview: (overview) => write(overviewLine(overview)),
      onEvent: (event) => {
        const line = parseEventLine(event, verbose);
        if (line) {
          write(line);
        }
      },
    });

    if (record) {
      write(`repo-doctor: transcript written to ${record}`);
    }

    const color =
      values["no-color"] !== true &&
      env.NO_COLOR === undefined &&
      (io.isTTY ?? Boolean(process.stdout.isTTY));

    const rendered = renderReport(result.report, result.meta, format, { color });
    if (out) {
      try {
        await writeFile(out, rendered, "utf8");
      } catch (error) {
        throw new Error(`Cannot write report to ${out}: ${(error as Error).message}`, {
          cause: error,
        });
      }
      write(`repo-doctor: report written to ${out}`);
    } else {
      io.stdout(rendered);
    }

    if (meetsThreshold(result.report.findings, failOn)) {
      write(`repo-doctor: --fail-on ${failOn} was hit.`);
      return 3;
    }

    return 0;
  } catch (error) {
    io.stderr(`${explainError(error).join("\n")}\n`);
    if (error instanceof UsageError) {
      io.stderr(`\n${USAGE}`);
      return 2;
    }
    if (error instanceof ConfigError) {
      return 2;
    }
    return 1;
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return (
      realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  runCli(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`repo-doctor: ${(error as Error).message}\n`);
      process.exitCode = 1;
    });
}
