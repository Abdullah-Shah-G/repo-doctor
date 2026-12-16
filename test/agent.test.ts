import { beforeAll, describe, expect, it } from "vitest";
import {
  SYSTEM_PROMPT,
  factsSheet,
  runAgent,
  type AgentEvent,
} from "../src/agent.js";
import type {
  AssistantMessage,
  ChatMessage,
  ChatOptions,
  ChatProvider,
} from "../src/llm.js";
import { FixtureSource, LocalSource } from "../src/local.js";
import {
  ReportError,
  validateReport,
  type Report,
} from "../src/report.js";
import type { Overview } from "../src/source.js";
import {
  ScriptedProvider,
  demoDir,
  loadExpectedReport,
} from "./helpers.js";

let source: LocalSource;
let overview: Overview;
let report: Report;

beforeAll(async () => {
  source = new LocalSource(demoDir);
  overview = await source.overview();
  report = await loadExpectedReport();
});

const finalTurn = (value: Report | string) => ({
  content: typeof value === "string" ? value : JSON.stringify(value),
  toolCalls: [],
});

describe("factsSheet", () => {
  it("includes computed facts and the sorted file tree", () => {
    const sheet = factsSheet(overview);
    expect(sheet).toContain("FACTS (computed, trust these):");
    expect(sheet).toContain('"repository": "local/example-repo"');
    expect(sheet).toContain('"fileCount": 5');
    expect(sheet).toContain('"hasCi": false');
    expect(sheet).toContain('"manifest": "package.json"');
    expect(sheet).toContain("FILES (5 of 5):");
    expect(sheet).toContain(".env (136 B)");
    expect(sheet.indexOf(".env (136 B)")).toBeLessThan(
      sheet.indexOf("package.json (327 B)"),
    );
  });

  it("stops the tree listing at 160 files and says how many are left", () => {
    const files = Array.from({ length: 170 }, (_, index) => ({
      path: `src/file-${String(index).padStart(3, "0")}.ts`,
      type: "blob" as const,
      size: 10,
    }));
    const big: Overview = {
      ...overview,
      files,
      facts: { ...overview.facts, fileCount: files.length },
    };
    const sheet = factsSheet(big);
    expect(sheet).toContain("FILES (160 of 170):");
    expect(sheet).toContain("... 10 more files; use list_files with a prefix to see them.");
    expect(sheet).not.toContain("src/file-169.ts");
  });
});

describe("runAgent", () => {
  it("calls tools, feeds results back and accepts a valid report", async () => {
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { name: "scan_secrets", arguments: { limit: 20 } },
          { name: "list_dependencies", arguments: {} },
        ],
      },
      {
        toolCalls: [
          { name: "read_file", arguments: { path: "src/server.js" } },
          { name: "read_file", arguments: { path: "src/db.js" } },
        ],
      },
      finalTurn(report),
    ]);
    const events: AgentEvent[] = [];

    const result = await runAgent({
      source,
      overview,
      provider,
      onEvent: (event) => events.push(event),
    });

    expect(result.report).toEqual(validateReport(report));
    expect(result.modelCalls).toBe(3);
    expect(result.toolCalls).toBe(4);
    expect(result.model).toBe("scripted");
    expect(result.fallbackUsed).toBe(false);
    expect(result.toolLog.map((entry) => entry.name)).toEqual([
      "scan_secrets",
      "list_dependencies",
      "read_file",
      "read_file",
    ]);
    expect(result.toolLog.every((entry) => entry.ok)).toBe(true);
    expect(result.toolLog[0]?.summary).toBe("5 files scanned, 3 hits");
    expect(result.toolLog[1]?.summary).toBe("4 deps, 1 loose");
    expect(result.toolLog[2]?.summary).toBe("1-30 of 30 lines");

    expect(events.filter((event) => event.type === "model").map((event) => event.step)).toEqual([
      1, 2, 3,
    ]);
    expect(events.filter((event) => event.type === "tool")).toHaveLength(4);

    const firstMessages = provider.calls[0];
    expect(firstMessages[0]).toEqual({ role: "system", content: SYSTEM_PROMPT });
    expect(firstMessages[1]?.content).toContain("FACTS (computed, trust these):");
    expect(provider.options[0]?.tools?.map((tool) => tool.name)).toEqual([
      "list_files",
      "read_file",
      "search_code",
      "scan_secrets",
      "list_dependencies",
    ]);

    const toolMessage = provider.calls[1]?.find((message) => message.role === "tool");
    expect(toolMessage?.role).toBe("tool");
    if (toolMessage?.role === "tool") {
      const payload = JSON.parse(toolMessage.content) as {
        ok: boolean;
        data: { hits: { preview: string }[] };
      };
      expect(payload.ok).toBe(true);
      expect(payload.data.hits[0]?.preview).toContain("sk_t***mple");
      expect(toolMessage.content).not.toContain("sk_test_exampleexampleexample");
    }
  });

  it("repairs invalid JSON and a report that cites a file outside the repo", async () => {
    const badPath: Report = {
      ...report,
      findings: [
        { ...report.findings[0]!, file: "src/ghost.js" },
        ...report.findings.slice(1),
      ],
    };
    const provider = new ScriptedProvider([
      finalTurn("I think this repo is fine."),
      finalTurn(badPath),
      finalTurn(`\`\`\`json\n${JSON.stringify(report)}\n\`\`\``),
    ]);
    const events: AgentEvent[] = [];

    const result = await runAgent({
      source,
      overview,
      provider,
      onEvent: (event) => events.push(event),
    });

    expect(result.report.findings).toHaveLength(12);
    expect(result.modelCalls).toBe(3);
    const repairs = events.filter((event) => event.type === "repair");
    expect(repairs).toHaveLength(2);
    expect(repairs[0]).toMatchObject({ attempt: 1 });
    if (repairs[0]?.type === "repair") {
      expect(repairs[0].issues[0]).toContain("JSON object");
    }
    if (repairs[1]?.type === "repair") {
      expect(repairs[1].issues[0]).toContain("src/ghost.js");
    }

    const secondCall = provider.calls[1]?.map((message) => message.content).join("\n") ?? "";
    expect(secondCall).toContain("failed validation");
    expect(provider.options[1]?.tools).toEqual([]);
  });

  it("gives up after two repair attempts", async () => {
    const provider = new ScriptedProvider([
      finalTurn("{}"),
      finalTurn("{}"),
      finalTurn("{}"),
    ]);

    await expect(runAgent({ source, overview, provider })).rejects.toMatchObject({
      name: "ReportError",
      message: "The model could not produce a valid report after 2 repairs.",
    });
    await expect(
      runAgent({
        source,
        overview,
        provider: new ScriptedProvider([
          finalTurn("{}"),
          finalTurn("{}"),
          finalTurn("{}"),
        ]),
      }),
    ).rejects.toBeInstanceOf(ReportError);
  });

  it("forces a final report with tools disabled after maxSteps", async () => {
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "scan_secrets", arguments: {} }] },
      { toolCalls: [{ name: "list_dependencies", arguments: {} }] },
      finalTurn(report),
    ]);

    const result = await runAgent({
      source,
      overview,
      provider,
      maxSteps: 2,
    });

    expect(result.report.findings).toHaveLength(12);
    expect(result.modelCalls).toBe(3);
    expect(result.toolCalls).toBe(2);
    expect(provider.options[2]?.tools).toEqual([]);
    const lastMessages = provider.calls[2] ?? [];
    const forced = lastMessages[lastMessages.length - 1];
    expect(forced?.role).toBe("user");
    expect(forced?.content).toContain("Tool budget reached");
  });

  it("turns unknown tools, bad arguments and non-JSON arguments into tool errors", async () => {
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { name: "delete_repo", arguments: {} },
          { name: "list_files", arguments: { limit: 0 } },
          { name: "read_file", arguments: null },
        ],
      },
      finalTurn(report),
    ]);

    const result = await runAgent({ source, overview, provider });

    expect(result.toolLog).toHaveLength(3);
    expect(result.toolLog.every((entry) => !entry.ok)).toBe(true);
    expect(result.toolLog[0]?.summary).toContain('no tool named "delete_repo"');
    expect(result.toolLog[1]?.summary).toContain("invalid");
    expect(result.toolLog[2]?.summary).toContain("not valid JSON");

    const toolMessages = (provider.calls[1] ?? []).filter(
      (message) => message.role === "tool",
    );
    expect(toolMessages).toHaveLength(3);
    expect(toolMessages[0]?.content).toContain("no tool named");
  });

  it("sums usage and relays fallback events from the provider", async () => {
    let calls = 0;
    const provider: ChatProvider = {
      label: "custom",
      model: "primary",
      async chat(_messages: ChatMessage[], options?: ChatOptions): Promise<AssistantMessage> {
        calls += 1;
        options?.onFallback?.("primary", "fallback", "primary overloaded");
        return {
          content: JSON.stringify(report),
          toolCalls: [],
          model: "fallback",
          usage: { promptTokens: 100, completionTokens: 25 },
        };
      },
    };
    const events: AgentEvent[] = [];

    const result = await runAgent({
      source,
      overview,
      provider,
      onEvent: (event) => events.push(event),
    });

    expect(calls).toBe(1);
    expect(result.usage).toEqual({ promptTokens: 100, completionTokens: 25 });
    expect(result.fallbackUsed).toBe(false);
    expect(events).toContainEqual({
      type: "fallback",
      from: "primary",
      to: "fallback",
      reason: "primary overloaded",
    });
    expect(result.model).toBe("fallback");
  });

  it("compacts older tool results when the history crosses the context budget", async () => {
    const fixture = new FixtureSource({
      files: {
        "big.txt": Array.from(
          { length: 80 },
          (_, index) => `${index + 1}: ${"x".repeat(120)}`,
        ).join("\n"),
      },
    });
    const fixtureOverview = await fixture.overview();
    const simpleReport: Report = {
      summary: "A synthetic fixture with one long file used to test context compaction.",
      findings: [
        {
          id: "long-file",
          title: "A single test file is too long for one read",
          severity: "low",
          category: "maintainability",
          file: "big.txt",
          line: 1,
          evidence: "The file contains 80 long lines and needs slicing.",
          recommendation: "Split the file or read it in smaller slices.",
          effort: "small",
        },
      ],
      nextSteps: ["Keep testing compaction."],
    };
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "read_file", arguments: { path: "big.txt" } }] },
      {
        toolCalls: [
          { name: "read_file", arguments: { path: "big.txt", startLine: 1, endLine: 80 } },
        ],
      },
      finalTurn(simpleReport),
    ]);

    const result = await runAgent({
      source: fixture,
      overview: fixtureOverview,
      provider,
    });

    expect(result.toolCalls).toBe(2);
    const sent = (provider.calls[2] ?? []).filter((message) => message.role === "tool");
    expect(sent).toHaveLength(2);
    const first = sent[0];
    const second = sent[1];
    expect(first?.role === "tool" ? first.content.length : 0).toBeLessThan(600);
    expect(first?.role === "tool" ? first.content : "").toContain(
      "compacted to save context",
    );
    expect(second?.role === "tool" ? second.content.length : 0).toBeGreaterThan(5_000);
  });

  it("marks a report as using a fallback when two models answered", async () => {
    let calls = 0;
    const provider: ChatProvider = {
      label: "custom",
      model: "primary",
      async chat(): Promise<AssistantMessage> {
        calls += 1;
        if (calls === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call_1",
                name: "list_files",
                arguments: { limit: 5 },
                rawArguments: '{"limit":5}',
              },
            ],
            model: "primary",
            usage: { promptTokens: 10, completionTokens: 2 },
          };
        }
        return {
          content: JSON.stringify(report),
          toolCalls: [],
          model: "fallback",
          usage: { promptTokens: 30, completionTokens: 8 },
        };
      },
    };

    const result = await runAgent({ source, overview, provider });

    expect(result.model).toBe("fallback");
    expect(result.fallbackUsed).toBe(true);
    expect(result.usage).toEqual({ promptTokens: 40, completionTokens: 10 });
  });

  it("does not let a provider failure be swallowed", async () => {
    const provider: ChatProvider = {
      label: "broken",
      model: "broken",
      async chat(): Promise<AssistantMessage> {
        throw new Error("upstream exploded");
      },
    };
    await expect(runAgent({ source, overview, provider })).rejects.toThrow(
      "upstream exploded",
    );
  });
});
