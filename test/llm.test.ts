import { describe, expect, it } from "vitest";
import {
  OpenAiProvider,
  ProviderError,
  type ChatMessage,
} from "../src/llm.js";
import { jsonResponse, queueFetch } from "./helpers.js";

function wire(
  message: Record<string, unknown>,
  options: { model?: string; prompt?: number; completion?: number } = {},
): Response {
  return jsonResponse({
    model: options.model ?? "primary",
    choices: [{ message }],
    usage: {
      prompt_tokens: options.prompt ?? 10,
      completion_tokens: options.completion ?? 5,
    },
  });
}

function providerWith(
  responses: (Response | Error)[],
  overrides: Partial<ConstructorParameters<typeof OpenAiProvider>[0]> = {},
) {
  const queue = queueFetch(responses);
  const sleeps: number[] = [];
  const provider = new OpenAiProvider({
    apiKey: "test-key",
    baseUrl: "https://llm.test/v1/",
    model: "primary",
    fallbackModel: "fallback",
    attempts: 2,
    fetchImpl: queue.fetchImpl as unknown as typeof fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...overrides,
  });
  return { provider, calls: queue.calls, sleeps };
}

describe("OpenAiProvider", () => {
  it("sends tools and parses content, tool calls and usage", async () => {
    const { provider, calls } = providerWith([
      wire(
        {
          content: "Looking.",
          tool_calls: [
            {
              id: "call_abc",
              function: { name: "read_file", arguments: '{"path":"src/a.ts"}' },
            },
            { function: { name: "list_files", arguments: "{}" } },
          ],
        },
        { prompt: 120, completion: 30 },
      ),
    ]);

    const response = await provider.chat([{ role: "user", content: "go" }], {
      tools: [
        {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
    });

    expect(calls[0]?.url).toBe("https://llm.test/v1/chat/completions");
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body.model).toBe("primary");
    expect(body.stream).toBe(false);
    expect(body.tool_choice).toBe("auto");
    expect(Array.isArray(body.tools)).toBe(true);
    expect(response.content).toBe("Looking.");
    expect(response.toolCalls).toEqual([
      {
        id: "call_abc",
        name: "read_file",
        arguments: { path: "src/a.ts" },
        rawArguments: '{"path":"src/a.ts"}',
      },
      {
        id: "call_2",
        name: "list_files",
        arguments: {},
        rawArguments: "{}",
      },
    ]);
    expect(response.usage).toEqual({ promptTokens: 120, completionTokens: 30 });
    expect(response.model).toBe("primary");
  });

  it("omits tools when none are given and tolerates null content", async () => {
    const { provider, calls } = providerWith([
      wire({ content: null }),
    ]);
    const response = await provider.chat([{ role: "user", content: "hi" }]);
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body.tools).toBeUndefined();
    expect(response.content).toBe("");
    expect(response.toolCalls).toEqual([]);
  });

  it("keeps non-JSON tool arguments as null instead of throwing", async () => {
    const { provider } = providerWith([
      wire({
        content: "",
        tool_calls: [{ id: "x", function: { name: "read_file", arguments: "{bad" } }],
      }),
    ]);
    const response = await provider.chat([{ role: "user", content: "go" }]);
    expect(response.toolCalls[0]?.arguments).toBeNull();
    expect(response.toolCalls[0]?.rawArguments).toBe("{bad");
  });

  it("serializes assistant tool calls and tool results on the wire", async () => {
    const { provider, calls } = providerWith([wire({ content: "done" })]);
    const messages: ChatMessage[] = [
      { role: "system", content: "s" },
      { role: "user", content: "u" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "call_1",
            name: "read_file",
            arguments: { path: "a.ts" },
            rawArguments: '{"path":"a.ts"}',
          },
        ],
      },
      { role: "tool", toolCallId: "call_1", name: "read_file", content: '{"ok":true}' },
    ];

    await provider.chat(messages);
    const body = JSON.parse(String(calls[0]?.init?.body)) as {
      messages: Record<string, unknown>[];
    };
    expect(body.messages[2]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"a.ts"}' },
        },
      ],
    });
    expect(body.messages[3]).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: '{"ok":true}',
    });
  });

  it("retries a 429 after Retry-After, then succeeds", async () => {
    const { provider, calls, sleeps } = providerWith([
      new Response("slow", { status: 429, headers: { "retry-after": "2" } }),
      wire({ content: "second try" }),
    ]);

    const response = await provider.chat([{ role: "user", content: "hi" }]);
    expect(response.content).toBe("second try");
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([2_000]);
  });

  it("retries a 5xx, then falls back to the second model", async () => {
    const fallbacks: string[] = [];
    const { provider, calls, sleeps } = providerWith([
      new Response("bad gateway", { status: 502 }),
      new Response("bad gateway", { status: 502 }),
      wire({ content: "from fallback" }, { model: "fallback" }),
    ]);

    const response = await provider.chat([{ role: "user", content: "hi" }], {
      onFallback: (from, to) => fallbacks.push(`${from}->${to}`),
    });

    expect(response.content).toBe("from fallback");
    expect(response.model).toBe("fallback");
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([400]);
    const models = calls.map(
      (call) => (JSON.parse(String(call.init?.body)) as { model: string }).model,
    );
    expect(models).toEqual(["primary", "primary", "fallback"]);
    expect(fallbacks).toEqual(["primary->fallback"]);
  });

  it("flags a 413 request-too-large instead of retrying the same request", async () => {
    const { provider, calls, sleeps } = providerWith(
      [
        new Response(
          JSON.stringify({
            error: {
              message:
                "Request too large for model `primary`: Limit 8000, Requested 9916",
            },
          }),
          { status: 413 },
        ),
      ],
      { fallbackModel: undefined },
    );

    await expect(provider.chat([{ role: "user", content: "hi" }])).rejects.toMatchObject({
      code: "too_large",
      status: 413,
    });
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("honors a retry delay mentioned in a 429 body", async () => {
    const { provider, calls, sleeps } = providerWith([
      new Response(
        JSON.stringify({
          error: {
            message: "Rate limit reached. Please try again in 2.5s. Need more tokens?",
          },
        }),
        { status: 429 },
      ),
      wire({ content: "after the wait" }),
    ]);

    const response = await provider.chat([{ role: "user", content: "hi" }]);
    expect(response.content).toBe("after the wait");
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([2_500]);
  });

  it("retries a provider-rejected tool call, then succeeds", async () => {
    const { provider, calls } = providerWith([
      new Response(
        JSON.stringify({
          error: {
            message:
              "Tool call validation failed: parameters for tool scan_secrets did not match schema",
            type: "invalid_request_error",
            code: "tool_use_failed",
          },
        }),
        { status: 400 },
      ),
      wire({ content: "second try" }),
    ]);

    const response = await provider.chat([{ role: "user", content: "hi" }]);
    expect(response.content).toBe("second try");
    expect(calls).toHaveLength(2);
  });

  it("falls back immediately when the model does not exist", async () => {
    const { provider, calls, sleeps } = providerWith([
      new Response(JSON.stringify({ error: { message: "model not found" } }), {
        status: 404,
      }),
      wire({ content: "fallback works" }, { model: "fallback" }),
    ]);

    const response = await provider.chat([{ role: "user", content: "hi" }]);
    expect(response.content).toBe("fallback works");
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([]);
  });

  it("does not retry or fall back when the key is rejected", async () => {
    const { provider, calls } = providerWith([
      new Response("bad key", { status: 401 }),
      wire({ content: "should not be reached" }),
    ]);

    await expect(provider.chat([{ role: "user", content: "hi" }])).rejects.toMatchObject({
      code: "auth",
      status: 401,
    });
    expect(calls).toHaveLength(1);
  });

  it("reports a timeout per attempt and can time out for real", async () => {
    const timeoutError = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const quick = providerWith([timeoutError], {
      attempts: 1,
      fallbackModel: undefined,
    });
    await expect(
      quick.provider.chat([{ role: "user", content: "hi" }]),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(quick.calls).toHaveLength(1);

    const slowFetch = (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });
    const hanging = providerWith([], {
      attempts: 1,
      timeoutMs: 20,
      fetchImpl: slowFetch as unknown as typeof fetch,
      fallbackModel: undefined,
    });
    await expect(
      hanging.provider.chat([{ role: "user", content: "hi" }]),
    ).rejects.toMatchObject({ code: "timeout" });
  });

  it("classifies network failures and gives up after the attempts", async () => {
    const { provider, calls, sleeps } = providerWith(
      [new TypeError("fetch failed"), new TypeError("fetch failed")],
      { fallbackModel: undefined },
    );
    await expect(
      provider.chat([{ role: "user", content: "hi" }]),
    ).rejects.toMatchObject({ code: "network" });
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([400]);
  });

  it("rejects a success response that is not JSON or has no choices", async () => {
    const notJson = providerWith([new Response("<html>ok</html>", { status: 200 })], {
      fallbackModel: undefined,
    });
    await expect(
      notJson.provider.chat([{ role: "user", content: "hi" }]),
    ).rejects.toMatchObject({ code: "bad_response" });

    const noChoices = providerWith([jsonResponse({ choices: [] })], {
      fallbackModel: undefined,
    });
    await expect(
      noChoices.provider.chat([{ role: "user", content: "hi" }]),
    ).rejects.toMatchObject({ code: "bad_response" });
  });

  it("stops when the caller aborts before or during a request", async () => {
    const before = providerWith([wire({ content: "never" })]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      before.provider.chat([{ role: "user", content: "hi" }], {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(before.calls).toHaveLength(0);

    const slowFetch = (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });
    const during = providerWith([], {
      attempts: 1,
      timeoutMs: 10_000,
      fetchImpl: slowFetch as unknown as typeof fetch,
    });
    const live = new AbortController();
    const pending = during.provider.chat([{ role: "user", content: "hi" }], {
      signal: live.signal,
    });
    live.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
  });

  it("refuses to start without a key", () => {
    expect(
      () =>
        new OpenAiProvider({
          apiKey: "  ",
          baseUrl: "https://llm.test",
          model: "m",
        }),
    ).toThrow(ProviderError);
  });
});
