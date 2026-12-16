import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentEvent } from "../src/agent.js";
import { loadConfig, type Config } from "../src/config.js";
import { analyzeRepository } from "../src/index.js";
import { loadTranscript } from "../src/replay.js";
import type { Report } from "../src/report.js";
import type { Overview } from "../src/source.js";
import {
  ScriptedProvider,
  demoDir,
  fixturesDir,
  loadExpectedReport,
  tempTree,
  type TempTree,
} from "./helpers.js";

let report: Report;
let config: Config;
let scratch: TempTree;

beforeAll(async () => {
  report = await loadExpectedReport();
  scratch = await tempTree({ "empty-config.json": "{}" });
  config = await loadConfig({ file: scratch.path("empty-config.json"), env: {} });
});

afterAll(async () => {
  await scratch.cleanup();
});

const transcriptPath = `${fixturesDir}/transcript.json`;

describe("analyzeRepository", () => {
  it("runs the offline demo against the fixture transcript", async () => {
    const overviews: Overview[] = [];
    const events: AgentEvent[] = [];

    const result = await analyzeRepository({
      source: { kind: "local", directory: demoDir },
      config,
      replay: transcriptPath,
      onOverview: (overview) => overviews.push(overview),
      onEvent: (event) => events.push(event),
    });

    expect(result.report).toEqual(report);
    expect(result.sourceKind).toBe("local");
    expect(result.meta).toMatchObject({
      ref: "local/example-repo",
      url: overviews[0]!.url,
      sourceLabel: "local directory",
      model: "scripted-fixture",
      modelCalls: 4,
      toolCalls: 6,
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    expect(result.meta.durationMs).toBeGreaterThanOrEqual(0);
    expect(overviews).toHaveLength(1);
    expect(overviews[0]?.facts.fileCount).toBe(5);
    expect(events.filter((event) => event.type === "model")).toHaveLength(4);
    expect(events.filter((event) => event.type === "tool")).toHaveLength(6);
  });

  it("replays the genuinely recorded live transcript offline", async () => {
    const transcriptPath = `${fixturesDir}/recorded-transcript.json`;
    const transcriptRaw = await readFile(transcriptPath, "utf8");
    expect(transcriptRaw).toContain("Genuine recording");
    expect(transcriptRaw).not.toContain("sk_test_exampleexampleexample");
    expect(transcriptRaw).not.toContain("ghp_exampleexampleexampleexampleexample");

    const result = await analyzeRepository({
      source: { kind: "local", directory: demoDir },
      config,
      replay: transcriptPath,
    });

    expect(result.meta).toMatchObject({
      ref: "local/example-repo",
      sourceLabel: "local directory",
      model: "openai/gpt-oss-120b",
      modelCalls: 7,
      toolCalls: 6,
    });
    expect(result.modelCalls).toBe(7);
    expect(result.toolCalls).toBe(6);
    expect(result.report.findings).toHaveLength(7);
    expect(result.report.nextSteps.length).toBeGreaterThanOrEqual(1);

    const serialized = JSON.stringify(result.report);
    expect(serialized).not.toContain("sk_test_exampleexampleexample");
    expect(serialized).not.toContain("ghp_exampleexampleexampleexampleexample");
    expect(serialized).not.toContain("dev-secret-do-not-use");
    expect(serialized).toContain("sk_t***mple");
  });

  it("analyzes a fixture source with a recorded clean report", async () => {
    const tree = await tempTree({
      "repo.json": JSON.stringify({
        ref: { owner: "acme", name: "demo" },
        description: "Fixture repo",
        files: { "README.md": "# Demo\n", "package.json": '{"name":"demo"}' },
      }),
      "clean.json": JSON.stringify({
        model: "scripted-fixture",
        responses: [
          {
            content: JSON.stringify({
              summary: "A tiny fixture repository with nothing worth changing today.",
              findings: [],
              nextSteps: ["Keep it small."],
            }),
            toolCalls: [],
          },
        ],
      }),
    });
    try {
      const result = await analyzeRepository({
        source: { kind: "fixture", path: tree.path("repo.json") },
        config,
        replay: tree.path("clean.json"),
      });
      expect(result.sourceKind).toBe("fixture");
      expect(result.meta.ref).toBe("acme/demo");
      expect(result.meta.sourceLabel).toBe("fixture");
      expect(result.meta.url).toBe("fixture://acme/demo");
      expect(result.report.findings).toEqual([]);
      expect(result.modelCalls).toBe(1);
      expect(result.toolCalls).toBe(0);
    } finally {
      await tree.cleanup();
    }
  });

  it("records a provider run and replays it to the same report", async () => {
    const tree = await tempTree({});
    try {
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
        {
          toolCalls: [
            { name: "read_file", arguments: { path: "package.json" } },
            { name: "read_file", arguments: { path: "README.md" } },
          ],
        },
        { content: JSON.stringify(report), toolCalls: [] },
      ]);

      const recordedPath = tree.path("recorded.json");
      const recorded = await analyzeRepository({
        source: { kind: "local", directory: demoDir },
        config,
        provider,
        record: recordedPath,
      });
      expect(recorded.report).toEqual(report);
      expect(recorded.meta.model).toBe("scripted");

      const raw = JSON.parse(await readFile(recordedPath, "utf8")) as {
        note: string;
        repo: string;
        model: string;
        responses: unknown[];
      };
      expect(raw.repo).toBe("local/example-repo");
      expect(raw.note).toContain("Recorded by repo-doctor");
      expect(raw.model).toBe("scripted");
      expect(raw.responses).toHaveLength(4);
      expect((await loadTranscript(recordedPath)).responses).toHaveLength(4);

      const replayed = await analyzeRepository({
        source: { kind: "local", directory: demoDir },
        config,
        replay: recordedPath,
      });
      expect(replayed.report).toEqual(recorded.report);
      expect(replayed.meta.modelCalls).toBe(4);
    } finally {
      await tree.cleanup();
    }
  });

  it("rejects conflicting replay and record options", async () => {
    await expect(
      analyzeRepository({
        source: { kind: "local", directory: demoDir },
        config,
        replay: transcriptPath,
        record: "recorded.json",
      }),
    ).rejects.toThrow(/cannot be used together/);
  });

  it("validates the repo identifier before touching GitHub", async () => {
    await expect(
      analyzeRepository({
        source: { kind: "github", repo: "not a repo" },
        config,
        replay: transcriptPath,
      }),
    ).rejects.toThrow(/Expected owner\/name/);
  });

  it("fails clearly for a missing local directory or transcript", async () => {
    await expect(
      analyzeRepository({
        source: { kind: "local", directory: `${demoDir}/definitely-missing` },
        config,
        replay: transcriptPath,
      }),
    ).rejects.toThrow(/no such directory/);

    await expect(
      analyzeRepository({
        source: { kind: "local", directory: demoDir },
        config,
        replay: `${fixturesDir}/missing-transcript.json`,
      }),
    ).rejects.toThrow(/Cannot read the transcript/);
  });
});
