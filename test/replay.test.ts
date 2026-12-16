import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { ProviderError } from "../src/llm.js";
import {
  RecordingProvider,
  ReplayProvider,
  loadTranscript,
} from "../src/replay.js";
import { ScriptedProvider, tempTree } from "./helpers.js";

const sampleTranscript = {
  note: "test fixture",
  repo: "acme/demo",
  model: "scripted-model",
  responses: [
    {
      content: "",
      toolCalls: [{ name: "list_files", arguments: { prefix: "src" } }],
      model: "scripted-model",
      usage: { promptTokens: 11, completionTokens: 2 },
    },
    {
      content: '{"summary":"done"}',
      toolCalls: [],
      usage: { promptTokens: 20, completionTokens: 9 },
    },
  ],
};

describe("loadTranscript", () => {
  it("loads a valid transcript", async () => {
    const tree = await tempTree({ "t.json": JSON.stringify(sampleTranscript) });
    try {
      const transcript = await loadTranscript(tree.path("t.json"));
      expect(transcript.model).toBe("scripted-model");
      expect(transcript.responses).toHaveLength(2);
      expect(transcript.responses[0]?.toolCalls[0]).toEqual({
        name: "list_files",
        arguments: { prefix: "src" },
      });
    } finally {
      await tree.cleanup();
    }
  });

  it("reports a missing file, invalid JSON and a wrong shape", async () => {
    const tree = await tempTree({
      "bad.json": "{ nope",
      "shape.json": JSON.stringify({ responses: [] }),
    });
    try {
      await expect(loadTranscript(tree.path("missing.json"))).rejects.toThrow(
        /Cannot read the transcript/,
      );
      await expect(loadTranscript(tree.path("bad.json"))).rejects.toThrow(
        /not valid JSON/,
      );
      await expect(loadTranscript(tree.path("shape.json"))).rejects.toThrow(
        /not a repo-doctor transcript/,
      );
    } finally {
      await tree.cleanup();
    }
  });
});

describe("ReplayProvider", () => {
  it("serves responses in order with synthetic tool call ids and usage", async () => {
    const tree = await tempTree({ "t.json": JSON.stringify(sampleTranscript) });
    try {
      const provider = new ReplayProvider(
        await loadTranscript(tree.path("t.json")),
        "replay:t.json",
      );
      expect(provider.label).toBe("replay:t.json");
      expect(provider.model).toBe("scripted-model");
      expect(provider.remaining).toBe(2);

      const first = await provider.chat([{ role: "user", content: "go" }]);
      expect(first.toolCalls).toEqual([
        {
          id: "call_1_1",
          name: "list_files",
          arguments: { prefix: "src" },
          rawArguments: '{"prefix":"src"}',
        },
      ]);
      expect(first.usage).toEqual({ promptTokens: 11, completionTokens: 2 });
      expect(first.model).toBe("scripted-model");
      expect(provider.remaining).toBe(1);

      const second = await provider.chat([{ role: "user", content: "again" }]);
      expect(second.content).toBe('{"summary":"done"}');
      expect(second.toolCalls).toEqual([]);
      expect(provider.remaining).toBe(0);

      await expect(provider.chat([])).rejects.toMatchObject({
        name: "ProviderError",
        code: "provider",
      });
      await expect(provider.chat([])).rejects.toBeInstanceOf(ProviderError);
    } finally {
      await tree.cleanup();
    }
  });

  it("defaults its label and model when the transcript has none", async () => {
    const provider = new ReplayProvider({
      responses: [{ content: "x", toolCalls: [] }],
    });
    expect(provider.label).toBe("replay");
    expect(provider.model).toBe("replay");
    const response = await provider.chat([]);
    expect(response.model).toBe("replay");
    expect(response.usage).toEqual({ promptTokens: 0, completionTokens: 0 });
  });
});

describe("RecordingProvider", () => {
  it("records a live provider's answers and replays them byte for byte", async () => {
    const tree = await tempTree({});
    try {
      const inner = new ScriptedProvider(sampleTranscript.responses);
      const recorder = new RecordingProvider(inner);
      const path = tree.path("recorded.json");

      const first = await recorder.chat([{ role: "user", content: "one" }]);
      const second = await recorder.chat([{ role: "user", content: "two" }]);
      expect(first.content).toBe("");
      expect(second.content).toBe('{"summary":"done"}');
      expect(recorder.responses).toHaveLength(2);

      await recorder.save(path, { repo: "acme/demo", note: "test fixture" });
      const saved = JSON.parse(await readFile(path, "utf8")) as {
        note: string;
        repo: string;
        model: string;
        responses: { toolCalls: { name: string; arguments: unknown }[] }[];
      };
      expect(saved.note).toBe("test fixture");
      expect(saved.repo).toBe("acme/demo");
      expect(saved.model).toBe("scripted");
      expect(saved.responses[0]?.toolCalls[0]).toEqual({
        name: "list_files",
        arguments: { prefix: "src" },
      });

      const replayed = new ReplayProvider(await loadTranscript(path));
      const replayFirst = await replayed.chat([{ role: "user", content: "one" }]);
      expect(replayFirst.toolCalls[0]).toMatchObject({
        name: "list_files",
        arguments: { prefix: "src" },
      });
      const replaySecond = await replayed.chat([{ role: "user", content: "two" }]);
      expect(replaySecond.content).toBe('{"summary":"done"}');
    } finally {
      await tree.cleanup();
    }
  });
});
