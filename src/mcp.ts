#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { z } from "zod";
import { loadConfig } from "./config.js";
import { analyzeRepository, type SourceRequest } from "./index.js";
import type { Report } from "./report.js";
import { renderReport, type ReportFormat } from "./render.js";
import { VERSION } from "./version.js";

type JsonRpcId = string | number | null;

type McpResponse = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

type McpRequest = {
  jsonrpc?: unknown;
  id?: JsonRpcId;
  method?: unknown;
  params?: unknown;
};

export type McpRunResult = {
  text: string;
  structuredContent: Report;
};

export type McpRunner = (args: {
  repo?: string;
  local?: string;
  format: ReportFormat;
}) => Promise<McpRunResult>;

export type McpServerOptions = {
  version?: string;
  run?: McpRunner;
};

const CallArgsSchema = z
  .object({
    repo: z.string().min(2).max(400).optional(),
    local: z.string().min(1).max(1_000).optional(),
    format: z.enum(["pretty", "markdown", "json"]).default("markdown"),
  })
  .strict()
  .refine((args) => Boolean(args.repo) !== Boolean(args.local), {
    message: "give exactly one of repo or local",
  });

export const REPO_DOCTOR_TOOL = {
  name: "repo_doctor",
  title: "Repository audit",
  description:
    "Audit a GitHub repository (or a local directory) for security, dependency, correctness and maintenance problems. Returns a prioritized report with exact file paths, line numbers and concrete fixes. Requires a model API key on the server.",
  inputSchema: {
    type: "object",
    properties: {
      repo: {
        type: "string",
        description: "owner/name or a github.com URL",
      },
      local: {
        type: "string",
        description: "absolute path to a directory on the machine running this server",
      },
      format: {
        type: "string",
        enum: ["markdown", "pretty", "json"],
        default: "markdown",
      },
    },
    additionalProperties: false,
    oneOf: [{ required: ["repo"] }, { required: ["local"] }],
  },
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
  },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function explain(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function createMcpServer(options: McpServerOptions = {}) {
  const version = options.version ?? VERSION;

  const defaultRun: McpRunner = async (args) => {
    const config = await loadConfig({ env: process.env });
    if (!config.apiKey) {
      throw new Error(
        "repo-doctor MCP has no model key. Set REPO_DOCTOR_API_KEY (or GROQ_API_KEY) in the environment that launches the server.",
      );
    }

    const source: SourceRequest = args.local
      ? { kind: "local", directory: args.local }
      : { kind: "github", repo: args.repo ?? "" };

    const result = await analyzeRepository({ source, config });
    return {
      text: renderReport(result.report, result.meta, args.format, { color: false }),
      structuredContent: result.report,
    };
  };

  const run = options.run ?? defaultRun;

  const handle = async (request: unknown): Promise<McpResponse | null> => {
    if (!isRecord(request) || request.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request." },
      };
    }

    const typed = request as McpRequest;
    const id: JsonRpcId =
      typeof typed.id === "string" || typeof typed.id === "number" ? typed.id : null;
    const notification = !("id" in request) || typed.id === undefined;

    const respond = (result: unknown): McpResponse | null =>
      notification ? null : { jsonrpc: "2.0", id, result };

    const fail = (code: number, message: string, data?: unknown): McpResponse | null =>
      notification
        ? null
        : { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } };

    if (typeof typed.method !== "string") {
      return fail(-32600, "Missing method.");
    }

    if (typed.method === "initialize") {
      const params = isRecord(typed.params) ? typed.params : {};
      const requested =
        typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";

      return respond({
        protocolVersion: requested,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "repo-doctor", version },
        instructions:
          "Call repo_doctor with a GitHub repo (owner/name or URL) or a local directory. It runs a read-only audit and returns a prioritized report.",
      });
    }

    if (typed.method === "notifications/initialized") {
      return null;
    }

    if (typed.method === "ping") {
      return respond({});
    }

    if (typed.method === "tools/list") {
      return respond({ tools: [REPO_DOCTOR_TOOL] });
    }

    if (typed.method === "tools/call") {
      if (!isRecord(typed.params)) {
        return fail(-32602, "tools/call needs params.");
      }

      const name = typed.params.name;
      if (name !== "repo_doctor") {
        return fail(-32602, `Unknown tool: ${String(name)}`);
      }

      const parsed = CallArgsSchema.safeParse(typed.params.arguments ?? {});
      if (!parsed.success) {
        return respond({
          content: [
            {
              type: "text",
              text: `Invalid arguments: ${parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "(root)"} ${issue.message}`)
                .join("; ")}`,
            },
          ],
          isError: true,
        });
      }

      try {
        const result = await run(parsed.data);
        return respond({
          content: [{ type: "text", text: result.text }],
          structuredContent: result.structuredContent,
          isError: false,
        });
      } catch (error) {
        return respond({
          content: [{ type: "text", text: `repo-doctor failed: ${explain(error)}` }],
          isError: true,
        });
      }
    }

    return fail(-32601, `Unknown method: ${typed.method}`);
  };

  return { handle };
}

export function startMcpServer(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const server = createMcpServer();
  const lines = createInterface({ input, crlfDelay: Infinity });
  let queue: Promise<void> = Promise.resolve();

  const write = (message: McpResponse) => {
    output.write(`${JSON.stringify(message)}\n`);
  };

  lines.on("line", (line) => {
    if (!line.trim()) {
      return;
    }
    queue = queue.then(async () => {
      let request: unknown;
      try {
        request = JSON.parse(line);
      } catch {
        write({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: the line is not JSON." },
        });
        return;
      }

      const response = await server.handle(request);
      if (response) {
        write(response);
      }
    });
  });

  return new Promise<void>((resolveClosed) => {
    lines.on("close", () => {
      void queue.finally(() => resolveClosed());
    });
  });
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  startMcpServer().catch((error: unknown) => {
    process.stderr.write(`repo-doctor-mcp: ${explain(error)}\n`);
    process.exitCode = 1;
  });
}
