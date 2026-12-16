import {
  type AssistantMessage,
  type ChatMessage,
  type ChatProvider,
  type Usage,
} from "./llm.js";
import { ReportError, parseReportText, type Report } from "./report.js";
import type { Overview, RepoSource } from "./source.js";
import { runTool, toolDefinitions } from "./tools.js";

export type ToolLogEntry = {
  step: number;
  name: string;
  arguments: unknown;
  ok: boolean;
  summary: string;
  durationMs: number;
};

export type AgentEvent =
  | { type: "model"; step: number }
  | { type: "tool"; entry: ToolLogEntry }
  | { type: "repair"; attempt: number; issues: string[] }
  | { type: "fallback"; from: string; to: string; reason: string };

export type AgentOptions = {
  source: RepoSource;
  overview: Overview;
  provider: ChatProvider;
  maxSteps?: number;
  maxFileBytes?: number;
  toolTimeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
};

export type AgentResult = {
  report: Report;
  modelCalls: number;
  toolCalls: number;
  toolLog: ToolLogEntry[];
  usage: Usage;
  model: string;
  fallbackUsed: boolean;
};

const MAX_REPAIRS = 2;
const MAX_TOOL_RESULT_CHARS = 12_000;
const MAX_TREE_LINES = 160;
// Keep the tool results sent to the model under a rough token budget. Providers
// with low tokens-per-minute tiers reject the whole request when the growing
// conversation (mostly file reads) crosses their limit.
const MAX_CONTEXT_TOOL_CHARS = 14_000;
const COMPACTED_TOOL_CHARS = 350;

export const SYSTEM_PROMPT = `You are repo-doctor, a senior engineer auditing a repository for its owner.

You receive deterministic facts about the repository and a sample of its file tree. You can call read-only tools to inspect files. Then you write one prioritized report.

Rules:
- Only cite file paths that appear in the tree or in a tool result. Only cite line numbers you actually saw in read_file.
- Evidence must be a short quote or a concrete fact you gathered. Never invent code.
- Never reproduce a credential. Refer to it by kind (for example "a hardcoded GitHub token") and cite the line.
- Be specific. "Add tests" is not a finding; "the /admin route has no test for a forged token" is.
- For a small repository, inspect every source file that could contain a finding (not just the first one) and the README before writing the report.
- Report each root cause once. Do not split one issue into several findings with different titles.
- Missing tests, CI, lockfile, license or docs are repo-level findings: file null, line null.
- Do not claim a CVE unless you are certain of it. Saying "pinned to 8.5.1 while 9.x is current" is safer and still useful.
- Severity: critical = exploitable now or data loss; high = likely security or correctness failure; medium = real dependency or maintenance risk; low = hygiene.
- Effort: small = under an hour, medium = about a day, large = needs design work.
- Aim for 5 to 12 findings. A short honest report beats padding.

When you are finished, reply with ONLY this JSON object (no prose, no code fence):
{
  "summary": "2-4 sentences: what this repository is, its overall shape, and the main risk.",
  "findings": [
    {
      "id": "lowercase-slug",
      "title": "Imperative, specific title",
      "severity": "critical" | "high" | "medium" | "low",
      "category": "security" | "dependencies" | "correctness" | "performance" | "maintainability" | "docs" | "ci",
      "file": "exact/path or null",
      "line": 12 or null,
      "evidence": "quote or concrete observation, max 400 chars",
      "recommendation": "the concrete fix, max 500 chars",
      "effort": "small" | "medium" | "large"
    }
  ],
  "nextSteps": ["three concrete actions, most important first"]
}

Findings must be ordered by severity, then category. Every id must be unique.`;

export function factsSheet(overview: Overview): string {
  const facts = {
    repository: `${overview.ref.owner}/${overview.ref.name}`,
    url: overview.url,
    description: overview.description,
    stars: overview.stars,
    defaultBranch: overview.defaultBranch,
    treeTruncated: overview.treeTruncated,
    ...overview.facts,
  };

  const blobs = overview.files
    .filter((entry) => entry.type === "blob")
    .sort((a, b) => a.path.localeCompare(b.path));

  const treeLines = blobs
    .slice(0, MAX_TREE_LINES)
    .map((entry) => `${entry.path} (${entry.size} B)`);

  if (blobs.length > treeLines.length) {
    treeLines.push(
      `... ${blobs.length - treeLines.length} more files; use list_files with a prefix to see them.`,
    );
  }

  return [
    "FACTS (computed, trust these):",
    JSON.stringify(facts, null, 2),
    "",
    `FILES (${Math.min(blobs.length, MAX_TREE_LINES)} of ${blobs.length}):`,
    ...treeLines,
  ].join("\n");
}

function summarizeOutcome(name: string, data: unknown): string {
  if (!data || typeof data !== "object") {
    return "ok";
  }

  const value = data as Record<string, unknown>;
  if (name === "list_files") {
    return `${value.returned ?? "?"} files${value.truncated ? " (truncated)" : ""}`;
  }
  if (name === "read_file") {
    return `${value.startLine}-${value.endLine} of ${value.totalLines} lines`;
  }
  if (name === "search_code") {
    return `${value.returned ?? 0} hits`;
  }
  if (name === "scan_secrets") {
    const hits = Array.isArray(value.hits) ? value.hits.length : 0;
    return `${value.scannedFiles ?? 0} files scanned, ${hits} hits`;
  }
  if (name === "list_dependencies") {
    return `${value.count ?? 0} deps, ${value.unpinnedCount ?? 0} loose`;
  }
  return "ok";
}

function toolMessage(outcome: { ok: boolean; data?: unknown; error?: string }): string {
  const text = JSON.stringify(outcome);
  if (text.length <= MAX_TOOL_RESULT_CHARS) {
    return text;
  }
  return JSON.stringify({
    ok: outcome.ok,
    truncated: true,
    note: "The result was too large and was cut. Narrow the query or read fewer lines.",
    preview: text.slice(0, MAX_TOOL_RESULT_CHARS),
  });
}

function compactHistory(messages: ChatMessage[]): ChatMessage[] {
  const toolIndices: number[] = [];
  let total = 0;
  for (const [index, message] of messages.entries()) {
    if (message.role === "tool") {
      toolIndices.push(index);
      total += message.content.length;
    }
  }
  if (total <= MAX_CONTEXT_TOOL_CHARS) {
    return messages;
  }

  const sizes = toolIndices.map((index) => {
    const message = messages[index];
    return message?.role === "tool" ? message.content.length : 0;
  });

  let fullCount = 0;
  let suffix = 0;
  for (let count = 1; count <= toolIndices.length; count += 1) {
    const size = sizes[sizes.length - count] ?? 0;
    const olderCount = toolIndices.length - count;
    if (suffix + size + olderCount * COMPACTED_TOOL_CHARS > MAX_CONTEXT_TOOL_CHARS) {
      break;
    }
    suffix += size;
    fullCount = count;
  }

  const compactedIndices = new Set(toolIndices.slice(0, toolIndices.length - fullCount));
  return messages.map((message, index) => {
    if (message.role !== "tool" || !compactedIndices.has(index)) {
      return message;
    }
    if (message.content.length <= COMPACTED_TOOL_CHARS) {
      return message;
    }
    return {
      ...message,
      content: `${message.content.slice(0, COMPACTED_TOOL_CHARS)} … [earlier result compacted to save context]`,
    };
  });
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms.`)), ms);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function runAgent(options: AgentOptions): Promise<AgentResult> {
  const {
    source,
    overview,
    provider,
    maxSteps = 8,
    maxFileBytes = 24_000,
    toolTimeoutMs = 60_000,
    signal,
    onEvent,
  } = options;

  const tools = toolDefinitions();
  const allowedPaths = new Set(
    overview.files.filter((entry) => entry.type === "blob").map((entry) => entry.path),
  );

  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        factsSheet(overview),
        "",
        "Inspect the repository and write the report. Start with scan_secrets and list_dependencies, then read the files you intend to cite. You have a limited number of model turns, so be deliberate.",
      ].join("\n"),
    },
  ];

  const usage: Usage = { promptTokens: 0, completionTokens: 0 };
  const toolLog: ToolLogEntry[] = [];
  const models = new Set<string>();
  let modelCalls = 0;
  let lastModel = provider.model;

  const record = (response: AssistantMessage): void => {
    usage.promptTokens += response.usage.promptTokens;
    usage.completionTokens += response.usage.completionTokens;
    models.add(response.model);
    lastModel = response.model;
    modelCalls += 1;
  };

  const onFallback = (from: string, to: string, reason: string): void => {
    onEvent?.({ type: "fallback", from, to, reason });
  };

  const chat = async (
    withTools: boolean,
    step: number,
  ): Promise<AssistantMessage> => {
    onEvent?.({ type: "model", step });
    const response = await provider.chat(compactHistory(messages), {
      tools: withTools ? tools : [],
      signal,
      onFallback,
    });
    record(response);
    return response;
  };

  const finalize = async (firstContent: string): Promise<Report> => {
    let content = firstContent;

    for (let attempt = 0; attempt <= MAX_REPAIRS; attempt += 1) {
      try {
        return parseReportText(content, { paths: allowedPaths });
      } catch (error) {
        if (!(error instanceof ReportError)) {
          throw error;
        }
        if (attempt === MAX_REPAIRS) {
          throw new ReportError(
            `The model could not produce a valid report after ${MAX_REPAIRS} repairs.`,
            error.issues,
          );
        }

        onEvent?.({ type: "repair", attempt: attempt + 1, issues: error.issues });
        messages.push({
          role: "user",
          content: [
            "That final answer failed validation:",
            ...error.issues.map((issue) => `- ${issue}`),
            "",
            "Reply with ONLY the corrected JSON object. No prose, no code fence.",
          ].join("\n"),
        });

        const response = await chat(false, modelCalls + 1);
        messages.push({
          role: "assistant",
          content: response.content,
          toolCalls: response.toolCalls,
        });
        content = response.content;
      }
    }

    throw new ReportError("The model did not produce a report.", []);
  };

  for (let step = 1; step <= maxSteps; step += 1) {
    const response = await chat(true, step);
    messages.push({
      role: "assistant",
      content: response.content,
      toolCalls: response.toolCalls,
    });

    if (response.toolCalls.length === 0) {
      const report = await finalize(response.content);
      return {
        report,
        modelCalls,
        toolCalls: toolLog.length,
        toolLog,
        usage,
        model: lastModel,
        fallbackUsed: models.size > 1,
      };
    }

    for (const call of response.toolCalls) {
      if (signal?.aborted) {
        throw new Error("The run was cancelled.");
      }

      const started = Date.now();
      let outcome: Awaited<ReturnType<typeof runTool>>;
      try {
        if (call.arguments === null) {
          outcome = {
            ok: false,
            error: `Arguments for ${call.name} are not valid JSON: ${call.rawArguments.slice(0, 200)}`,
          };
        } else {
          outcome = await withTimeout(
            runTool(call.name, call.arguments, {
              source,
              overview,
              maxBytes: maxFileBytes,
            }),
            toolTimeoutMs,
            call.name,
          );
        }
      } catch (error) {
        outcome = { ok: false, error: (error as Error).message };
      }

      const durationMs = Date.now() - started;
      const entry: ToolLogEntry = {
        step,
        name: call.name,
        arguments: call.arguments,
        ok: outcome.ok,
        summary: outcome.ok
          ? summarizeOutcome(call.name, outcome.data)
          : `error: ${outcome.error.slice(0, 120)}`,
        durationMs,
      };
      toolLog.push(entry);
      onEvent?.({ type: "tool", entry });

      messages.push({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content: toolMessage(outcome),
      });
    }
  }

  messages.push({
    role: "user",
    content:
      "Tool budget reached. Stop calling tools and write the final report now from the evidence you have. Reply with only the JSON object.",
  });

  const response = await chat(false, modelCalls + 1);
  messages.push({
    role: "assistant",
    content: response.content,
    toolCalls: response.toolCalls,
  });

  const report = await finalize(response.content);
  return {
    report,
    modelCalls,
    toolCalls: toolLog.length,
    toolLog,
    usage,
    model: lastModel,
    fallbackUsed: models.size > 1,
  };
}
