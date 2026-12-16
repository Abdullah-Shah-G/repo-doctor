import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AssistantMessage,
  ChatMessage,
  ChatOptions,
  ChatProvider,
  ToolCall,
} from "../src/llm.js";
import type { Report } from "../src/report.js";

export const demoDir = fileURLToPath(new URL("../demo/example-repo", import.meta.url));
export const fixturesDir = fileURLToPath(new URL("./fixtures", import.meta.url));

export type TempTree = {
  dir: string;
  path: (relative: string) => string;
  cleanup: () => Promise<void>;
};

export async function tempTree(
  files: Record<string, string | Buffer> = {},
  prefix = "repo-doctor-test-",
): Promise<TempTree> {
  const dir = await mkdtemp(join(tmpdir(), prefix));

  for (const [relative, content] of Object.entries(files)) {
    const target = join(dir, relative);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }

  return {
    dir,
    path: (relative: string) => join(dir, relative),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

export async function tempFile(
  name: string,
  content: string,
): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const tree = await tempTree({ [name]: content });
  return { path: tree.path(name), cleanup: tree.cleanup };
}

export async function loadExpectedReport(): Promise<Report> {
  return JSON.parse(
    await readFile(join(fixturesDir, "expected-report.json"), "utf8"),
  ) as Report;
}

export type ScriptedResponse = {
  content?: string;
  toolCalls?: { name: string; arguments: unknown }[];
  model?: string;
};

/** A ChatProvider that returns prewritten turns, so tests never touch a model. */
export class ScriptedProvider implements ChatProvider {
  readonly label = "scripted";
  readonly model = "scripted";
  readonly calls: ChatMessage[][] = [];
  readonly options: (ChatOptions | undefined)[] = [];
  private readonly queue: ScriptedResponse[];

  constructor(responses: ScriptedResponse[]) {
    this.queue = [...responses];
  }

  async chat(messages: ChatMessage[], options?: ChatOptions): Promise<AssistantMessage> {
    this.calls.push([...messages]);
    this.options.push(options);
    const next = this.queue.shift();
    if (!next) {
      throw new Error("The scripted provider ran out of responses.");
    }

    const toolCalls: ToolCall[] = (next.toolCalls ?? []).map((call, index) => ({
      id: `call_${this.calls.length}_${index + 1}`,
      name: call.name,
      arguments: call.arguments,
      rawArguments: JSON.stringify(call.arguments ?? {}),
    }));

    return {
      content: next.content ?? "",
      toolCalls,
      model: next.model ?? "scripted",
      usage: { promptTokens: 0, completionTokens: 0 },
    };
  }
}

export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export type FetchCall = { url: string; init: RequestInit | undefined };

export function queueFetch(responses: (Response | Error)[]): {
  calls: FetchCall[];
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
} {
  const calls: FetchCall[] = [];
  let index = 0;

  return {
    calls,
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), init });
      const next = responses[index];
      index += 1;
      if (!next) {
        throw new Error("The fake fetch ran out of responses.");
      }
      if (next instanceof Error) {
        throw next;
      }
      return next;
    },
  };
}
