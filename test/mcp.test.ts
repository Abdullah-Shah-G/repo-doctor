import { PassThrough } from "node:stream";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Report } from "../src/report.js";
import {
  REPO_DOCTOR_TOOL,
  createMcpServer,
  startMcpServer,
  type McpRunner,
} from "../src/mcp.js";
import { demoDir, loadExpectedReport } from "./helpers.js";

let report: Report;
const originalEnv = {
  REPO_DOCTOR_API_KEY: process.env.REPO_DOCTOR_API_KEY,
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
};

beforeAll(async () => {
  report = await loadExpectedReport();
});

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

function request(id: number | string | null, method: string, params?: unknown) {
  return {
    jsonrpc: "2.0",
    ...(id === null ? {} : { id }),
    method,
    ...(params === undefined ? {} : { params }),
  };
}

describe("createMcpServer", () => {
  it("handles initialize, initialized, ping and tools/list", async () => {
    const server = createMcpServer({ version: "9.9.9" });

    const init = await server.handle(
      request(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {} }),
    );
    expect(init).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "repo-doctor", version: "9.9.9" },
        instructions: expect.stringContaining("repo_doctor"),
      },
    });

    const fallbackProtocol = await server.handle(request("a", "initialize", {}));
    expect(fallbackProtocol?.result).toMatchObject({ protocolVersion: "2024-11-05" });

    expect(await server.handle(request(null, "notifications/initialized"))).toBeNull();
    expect(await server.handle(request(2, "ping"))).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {},
    });

    const list = await server.handle(request(3, "tools/list"));
    expect(list?.result).toEqual({ tools: [REPO_DOCTOR_TOOL] });
    expect(REPO_DOCTOR_TOOL.name).toBe("repo_doctor");
    expect(REPO_DOCTOR_TOOL.inputSchema.additionalProperties).toBe(false);
    expect(REPO_DOCTOR_TOOL.inputSchema.oneOf).toEqual([
      { required: ["repo"] },
      { required: ["local"] },
    ]);
  });

  it("calls the runner and returns text plus structured content", async () => {
    const calls: Parameters<McpRunner>[0][] = [];
    const run: McpRunner = async (args) => {
      calls.push(args);
      return { text: `rendered ${args.format}`, structuredContent: report };
    };
    const server = createMcpServer({ run });

    const repoCall = await server.handle(
      request(1, "tools/call", { name: "repo_doctor", arguments: { repo: "acme/demo" } }),
    );
    expect(repoCall).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: "rendered markdown" }],
        structuredContent: report,
        isError: false,
      },
    });
    expect(calls[0]).toEqual({ repo: "acme/demo", format: "markdown" });

    const localCall = await server.handle(
      request(
        2,
        "tools/call",
        { name: "repo_doctor", arguments: { local: demoDir, format: "json" } },
      ),
    );
    expect(localCall?.result).toMatchObject({ isError: false });
    expect(calls[1]).toEqual({ local: demoDir, format: "json" });
  });

  it("returns isError content for invalid arguments instead of running", async () => {
    let ran = false;
    const server = createMcpServer({
      run: async () => {
        ran = true;
        return { text: "", structuredContent: report };
      },
    });

    const both = await server.handle(
      request(1, "tools/call", {
        name: "repo_doctor",
        arguments: { repo: "acme/demo", local: demoDir },
      }),
    );
    expect(both?.result).toMatchObject({ isError: true });
    expect(JSON.stringify(both)).toContain("exactly one of repo or local");

    const neither = await server.handle(
      request(2, "tools/call", { name: "repo_doctor", arguments: {} }),
    );
    expect(neither?.result).toMatchObject({ isError: true });

    const extra = await server.handle(
      request(3, "tools/call", {
        name: "repo_doctor",
        arguments: { repo: "acme/demo", depth: 3 },
      }),
    );
    expect(extra?.result).toMatchObject({ isError: true });
    expect(JSON.stringify(extra)).toContain("Invalid arguments");

    const missing = await server.handle(request(4, "tools/call", { name: "repo_doctor" }));
    expect(missing?.result).toMatchObject({ isError: true });
    expect(ran).toBe(false);
  });

  it("reports runner failures as isError content", async () => {
    const server = createMcpServer({
      run: async () => {
        throw new Error("model unavailable");
      },
    });
    const response = await server.handle(
      request(1, "tools/call", { name: "repo_doctor", arguments: { repo: "a/b" } }),
    );
    expect(response?.result).toEqual({
      content: [{ type: "text", text: "repo-doctor failed: model unavailable" }],
      isError: true,
    });
  });

  it("rejects malformed requests, unknown tools and unknown methods", async () => {
    const server = createMcpServer({ run: async () => ({ text: "", structuredContent: report }) });

    expect(await server.handle("hello")).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid JSON-RPC request." },
    });
    expect(await server.handle({ jsonrpc: "1.0", id: 1, method: "ping" })).toMatchObject({
      error: { code: -32600 },
    });
    expect(await server.handle({ jsonrpc: "2.0", id: 1 })).toMatchObject({
      error: { code: -32600, message: "Missing method." },
    });

    const unknownTool = await server.handle(
      request(2, "tools/call", { name: "other", arguments: {} }),
    );
    expect(unknownTool).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32602, message: "Unknown tool: other" },
    });

    const noParams = await server.handle(request(3, "tools/call"));
    expect(noParams).toMatchObject({ error: { code: -32602 } });

    const unknownMethod = await server.handle(request(4, "resources/list"));
    expect(unknownMethod).toEqual({
      jsonrpc: "2.0",
      id: 4,
      error: { code: -32601, message: "Unknown method: resources/list" },
    });

    expect(await server.handle(request(null, "notifications/cancelled", {}))).toBeNull();
  });

  it("explains a missing API key in the default runner", async () => {
    delete process.env.REPO_DOCTOR_API_KEY;
    delete process.env.GROQ_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const server = createMcpServer();
    const response = await server.handle(
      request(1, "tools/call", { name: "repo_doctor", arguments: { local: demoDir } }),
    );
    expect(response?.result).toMatchObject({ isError: true });
    expect(JSON.stringify(response)).toContain("no model key");
  });
});

describe("startMcpServer stdio loop", () => {
  it("processes newline-delimited JSON-RPC, keeps order and skips notifications", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });

    const done = startMcpServer(input, output);

    input.write("\n");
    input.write("this is not json\n");
    input.write(`${JSON.stringify(request(1, "initialize", { protocolVersion: "2024-11-05" }))}\n`);
    input.write(`${JSON.stringify(request(null, "notifications/initialized"))}\n`);
    input.write(`${JSON.stringify(request(2, "tools/list"))}\n`);
    input.write(`${JSON.stringify(request(3, "ping"))}\n`);
    input.end();
    await done;

    const responses = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: unknown; result?: unknown; error?: { code: number } });

    expect(responses).toHaveLength(4);
    expect(responses[0]?.error?.code).toBe(-32700);
    expect(responses[1]?.id).toBe(1);
    expect(responses[1]?.result).toMatchObject({ serverInfo: { name: "repo-doctor" } });
    expect(responses[2]?.id).toBe(2);
    expect(responses[3]).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
  });
});
