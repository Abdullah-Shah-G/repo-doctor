import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import {
  ProviderError,
  type AssistantMessage,
  type ChatMessage,
  type ChatOptions,
  type ChatProvider,
} from "./llm.js";

export const TranscriptResponseSchema = z.object({
  content: z.string().default(""),
  toolCalls: z
    .array(
      z.object({
        name: z.string().min(1),
        arguments: z.unknown(),
      }),
    )
    .default([]),
  model: z.string().optional(),
  usage: z
    .object({
      promptTokens: z.number().optional(),
      completionTokens: z.number().optional(),
    })
    .optional(),
});

export const TranscriptSchema = z.object({
  note: z.string().optional(),
  repo: z.string().optional(),
  model: z.string().optional(),
  responses: z.array(TranscriptResponseSchema).min(1),
});

export type Transcript = z.infer<typeof TranscriptSchema>;
export type TranscriptResponse = z.infer<typeof TranscriptResponseSchema>;

export async function loadTranscript(path: string): Promise<Transcript> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new Error(`Cannot read the transcript ${path}: ${(error as Error).message}`, {
      cause: error,
    });
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${(error as Error).message}`, {
      cause: error,
    });
  }

  const parsed = TranscriptSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`${path} is not a repo-doctor transcript:\n${issues}`);
  }

  return parsed.data;
}

/**
 * Serves a recorded transcript instead of calling a model. This is what makes
 * the tests and the offline demo deterministic.
 */
export class ReplayProvider implements ChatProvider {
  readonly label: string;
  readonly model: string;
  private readonly responses: TranscriptResponse[];
  private index = 0;

  constructor(
    readonly transcript: Transcript,
    label = "replay",
  ) {
    this.label = label;
    this.model = transcript.model ?? "replay";
    this.responses = transcript.responses;
  }

  get remaining(): number {
    return this.responses.length - this.index;
  }

  async chat(_messages: ChatMessage[], _options?: ChatOptions): Promise<AssistantMessage> {
    const response = this.responses[this.index];
    if (!response) {
      throw new ProviderError(
        `The transcript is exhausted after ${this.responses.length} responses; add the next exchange or re-record it.`,
        "provider",
      );
    }
    this.index += 1;

    return {
      content: response.content,
      toolCalls: response.toolCalls.map((call, index) => ({
        id: `call_${this.index}_${index + 1}`,
        name: call.name,
        arguments: call.arguments,
        rawArguments: JSON.stringify(call.arguments ?? {}),
      })),
      model: response.model ?? this.transcript.model ?? "replay",
      usage: {
        promptTokens: response.usage?.promptTokens ?? 0,
        completionTokens: response.usage?.completionTokens ?? 0,
      },
    };
  }
}

/** Wraps a live provider and collects its answers so they can be replayed later. */
export class RecordingProvider implements ChatProvider {
  readonly label: string;
  readonly model: string;
  readonly responses: TranscriptResponse[] = [];
  private readonly inner: ChatProvider;

  constructor(inner: ChatProvider) {
    this.inner = inner;
    this.label = inner.label;
    this.model = inner.model;
  }

  async chat(messages: ChatMessage[], options?: ChatOptions): Promise<AssistantMessage> {
    const response = await this.inner.chat(messages, options);
    this.responses.push({
      content: response.content,
      toolCalls: response.toolCalls.map((call) => ({
        name: call.name,
        arguments: call.arguments,
      })),
      model: response.model,
      usage: response.usage,
    });
    return response;
  }

  async save(path: string, meta: { repo?: string; note?: string } = {}): Promise<void> {
    const transcript: Transcript = {
      ...(meta.note ? { note: meta.note } : {}),
      ...(meta.repo ? { repo: meta.repo } : {}),
      model: this.model,
      responses: this.responses,
    };
    await writeFile(path, `${JSON.stringify(transcript, null, 2)}\n`, "utf8");
  }
}
