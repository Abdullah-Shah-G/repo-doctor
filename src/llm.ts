import { z } from "zod";

export type JsonSchema = Record<string, unknown>;

export type ToolDefinition = {
  name: string;
  description: string;
  parameters: JsonSchema;
};

export type ToolCall = {
  id: string;
  name: string;
  /** Parsed JSON, or null when the model sent arguments that are not JSON. */
  arguments: unknown;
  rawArguments: string;
};

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export type Usage = { promptTokens: number; completionTokens: number };

export type AssistantMessage = {
  content: string;
  toolCalls: ToolCall[];
  model: string;
  usage: Usage;
};

export type ChatOptions = {
  tools?: ToolDefinition[];
  signal?: AbortSignal;
  onFallback?: (from: string, to: string, reason: string) => void;
};

export interface ChatProvider {
  readonly label: string;
  readonly model: string;
  chat(messages: ChatMessage[], options?: ChatOptions): Promise<AssistantMessage>;
}

export type ProviderErrorCode =
  | "missing_key"
  | "auth"
  | "rate_limit"
  | "network"
  | "timeout"
  | "model"
  | "tool_call"
  | "too_large"
  | "provider"
  | "bad_response"
  | "aborted";

export class ProviderError extends Error {
  override name = "ProviderError";

  constructor(
    message: string,
    readonly code: ProviderErrorCode,
    readonly status = 0,
    readonly retryAfterMs = 0,
  ) {
    super(message);
  }
}

export type OpenAiProviderOptions = {
  apiKey: string;
  baseUrl: string;
  model: string;
  fallbackModel?: string | undefined;
  temperature?: number;
  timeoutMs?: number;
  attempts?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const WireSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable().optional(),
          tool_calls: z
            .array(
              z.object({
                id: z.string().optional(),
                function: z.object({
                  name: z.string(),
                  arguments: z.string().optional(),
                }),
              }),
            )
            .optional(),
        }),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
    })
    .optional(),
});

function wireMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((message) => {
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: message.content.trim() ? message.content : null,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments:
              typeof call.rawArguments === "string" && call.rawArguments
                ? call.rawArguments
                : JSON.stringify(call.arguments ?? {}),
          },
        })),
      };
    }

    if (message.role === "tool") {
      return {
        role: "tool",
        tool_call_id: message.toolCallId,
        content: message.content,
      };
    }

    return { role: message.role, content: message.content };
  });
}

function snippet(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

function retryAfterHintMs(text: string): number {
  const match = /try again in ([\d.]+)\s*(ms|s)\b/i.exec(text);
  if (!match) {
    return 0;
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value)) {
    return 0;
  }
  const ms = match[2]?.toLowerCase() === "ms" ? value : value * 1_000;
  return Math.min(30_000, Math.max(0, Math.ceil(ms)));
}

function retryAfterMs(response: Response): number {
  const header = response.headers.get("retry-after");
  if (!header) {
    return 0;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds)) {
    return Math.min(10_000, Math.max(0, seconds * 1_000));
  }
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.min(10_000, Math.max(0, date - Date.now())) : 0;
}

/**
 * An OpenAI-compatible chat provider with per-attempt timeouts, bounded retries
 * and a fallback model. Errors are typed so the CLI can explain what to fix.
 */
export class OpenAiProvider implements ChatProvider {
  readonly label: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fallbackModel: string | undefined;
  private readonly temperature: number;
  private readonly timeoutMs: number;
  private readonly attempts: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  readonly model: string;

  constructor(options: OpenAiProviderOptions) {
    if (!options.apiKey.trim()) {
      throw new ProviderError(
        "No API key. Set REPO_DOCTOR_API_KEY or GROQ_API_KEY (or apiKey in repo-doctor.config.json).",
        "missing_key",
      );
    }

    this.apiKey = options.apiKey.trim();
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.model = options.model;
    this.fallbackModel =
      options.fallbackModel && options.fallbackModel !== options.model
        ? options.fallbackModel
        : undefined;
    this.temperature = options.temperature ?? 0.2;
    this.timeoutMs = options.timeoutMs ?? 45_000;
    this.attempts = Math.max(1, options.attempts ?? 3);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? defaultSleep;
    this.label = this.fallbackModel
      ? `${this.model} (fallback ${this.fallbackModel})`
      : this.model;
  }

  async chat(messages: ChatMessage[], options: ChatOptions = {}): Promise<AssistantMessage> {
    const models = [this.model, ...(this.fallbackModel ? [this.fallbackModel] : [])];
    let lastError: ProviderError | null = null;

    for (const [index, model] of models.entries()) {
      try {
        return await this.callModel(model, messages, options);
      } catch (error) {
        const providerError =
          error instanceof ProviderError
            ? error
            : new ProviderError((error as Error).message, "provider");

        if (providerError.code === "aborted" || providerError.code === "auth") {
          throw providerError;
        }

        lastError = providerError;
        const next = models[index + 1];
        if (!next) {
          break;
        }
        options.onFallback?.(model, next, providerError.message);
      }
    }

    throw lastError ?? new ProviderError("The model call failed.", "provider");
  }

  private async callModel(
    model: string,
    messages: ChatMessage[],
    options: ChatOptions,
  ): Promise<AssistantMessage> {
    let lastError: ProviderError | null = null;

    for (let attempt = 1; attempt <= this.attempts; attempt += 1) {
      try {
        return await this.callOnce(model, messages, options);
      } catch (error) {
        const providerError =
          error instanceof ProviderError
            ? error
            : new ProviderError((error as Error).message, "provider");

        if (providerError.code === "aborted") {
          throw providerError;
        }

        const retryable =
          providerError.code === "rate_limit" ||
          providerError.code === "network" ||
          providerError.code === "timeout" ||
          providerError.code === "tool_call" ||
          (providerError.code === "provider" && providerError.status >= 500);

        lastError = providerError;
        if (!retryable || attempt === this.attempts) {
          throw providerError;
        }

        const backoff = Math.min(4_000, 400 * 2 ** (attempt - 1));
        await this.sleep(providerError.retryAfterMs || backoff);
      }
    }

    throw lastError ?? new ProviderError("The model call failed.", "provider");
  }

  private async callOnce(
    model: string,
    messages: ChatMessage[],
    options: ChatOptions,
  ): Promise<AssistantMessage> {
    if (options.signal?.aborted) {
      throw new ProviderError("The run was cancelled.", "aborted");
    }

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeout])
      : timeout;

    const body: Record<string, unknown> = {
      model,
      messages: wireMessages(messages),
      temperature: this.temperature,
      stream: false,
    };

    if (options.tools && options.tools.length > 0) {
      body.tools = options.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
      body.tool_choice = "auto";
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
          "user-agent": "repo-doctor",
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw new ProviderError("The run was cancelled.", "aborted");
      }
      if (timeout.aborted || (error as Error).name === "TimeoutError") {
        throw new ProviderError(
          `${model} took longer than ${this.timeoutMs} ms to answer.`,
          "timeout",
        );
      }
      throw new ProviderError(
        `Could not reach ${this.baseUrl}: ${(error as Error).message}`,
        "network",
      );
    }

    const text = await response.text();

    if (!response.ok) {
      const detail = snippet(text);
      const status = response.status;

      if (status === 401 || status === 403) {
        throw new ProviderError(
          `The provider rejected the key (${status}). ${detail}`,
          "auth",
          status,
        );
      }

      if (status === 429) {
        const waitMs = Math.max(retryAfterMs(response), retryAfterHintMs(text));
        throw new ProviderError(
          `The provider is rate limiting this key (429). ${detail}`,
          "rate_limit",
          status,
          waitMs,
        );
      }

      if (
        status === 413 ||
        (status === 400 &&
          /context[_ -]?length|request too large|too many tokens/i.test(detail))
      ) {
        throw new ProviderError(
          `The request for "${model}" exceeded the provider's size limit (${status}). ${detail}`,
          "too_large",
          status,
        );
      }

      if (
        status === 400 &&
        /tool_use_failed|tool call validation failed/i.test(detail)
      ) {
        throw new ProviderError(
          `The provider rejected a tool call generated by "${model}" (400). ${detail}`,
          "tool_call",
          status,
        );
      }

      if (status === 404 || (status === 400 && /model/i.test(detail))) {
        throw new ProviderError(
          `The provider does not have the model "${model}". ${detail}`,
          "model",
          status,
        );
      }

      throw new ProviderError(
        `The provider answered ${status}: ${detail || "no body"}`,
        status >= 500 ? "provider" : "bad_response",
        status,
        retryAfterMs(response),
      );
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new ProviderError(
        `The provider sent something that is not JSON: ${snippet(text)}`,
        "bad_response",
      );
    }

    const parsed = WireSchema.safeParse(json);
    if (!parsed.success) {
      throw new ProviderError(
        `The provider sent an unexpected shape: ${parsed.error.issues
          .map((issue) => issue.message)
          .join("; ")}`,
        "bad_response",
      );
    }

    const choice = parsed.data.choices[0];
    if (!choice) {
      throw new ProviderError("The provider sent no choices.", "bad_response");
    }

    const toolCalls: ToolCall[] = (choice.message.tool_calls ?? []).map((call, index) => {
      const rawArguments = call.function.arguments ?? "{}";
      let args: unknown = null;
      try {
        args = JSON.parse(rawArguments);
      } catch {
        // Keep null: the agent will report the invalid arguments back to the model.
      }

      return {
        id: call.id && call.id.trim() ? call.id : `call_${index + 1}`,
        name: call.function.name,
        arguments: args,
        rawArguments,
      };
    });

    return {
      content: choice.message.content ?? "",
      toolCalls,
      model: parsed.data.model ?? model,
      usage: {
        promptTokens: parsed.data.usage?.prompt_tokens ?? 0,
        completionTokens: parsed.data.usage?.completion_tokens ?? 0,
      },
    };
  }
}
