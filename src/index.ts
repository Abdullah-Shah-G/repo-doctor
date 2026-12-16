import { basename } from "node:path";
import { runAgent, type AgentEvent, type AgentResult } from "./agent.js";
import type { Config } from "./config.js";
import { GitHubClient, GitHubSource } from "./github.js";
import { OpenAiProvider, type ChatProvider } from "./llm.js";
import { FixtureSource, LocalSource, loadFixture } from "./local.js";
import { RecordingProvider, ReplayProvider, loadTranscript } from "./replay.js";
import { parseRepoRef, type RepoRef } from "./repo.js";
import type { ReportMeta } from "./render.js";
import type { Overview, RepoSource } from "./source.js";

export type SourceRequest =
  | { kind: "github"; repo: string }
  | { kind: "local"; directory: string }
  | { kind: "fixture"; path: string };

export type AnalyzeOptions = {
  source: SourceRequest;
  config: Config;
  replay?: string | undefined;
  record?: string | undefined;
  /** Inject a provider directly (used by tests and embedders); ignores replay and apiKey. */
  provider?: ChatProvider | undefined;
  onEvent?: ((event: AgentEvent) => void) | undefined;
  onOverview?: ((overview: Overview) => void) | undefined;
  signal?: AbortSignal | undefined;
};

export type AnalysisResult = AgentResult & {
  meta: ReportMeta;
  source: RepoSource;
  sourceKind: "github" | "local" | "fixture";
};

function sourceKindLabel(kind: "github" | "local" | "fixture"): string {
  if (kind === "github") {
    return "GitHub";
  }
  return kind === "local" ? "local directory" : "fixture";
}

async function createSource(
  request: SourceRequest,
  config: Config,
): Promise<{ source: RepoSource; kind: "github" | "local" | "fixture" }> {
  if (request.kind === "local") {
    return { source: new LocalSource(request.directory), kind: "local" };
  }

  if (request.kind === "fixture") {
    return { source: await loadFixture(request.path), kind: "fixture" };
  }

  const ref: RepoRef = parseRepoRef(request.repo);
  const client = new GitHubClient({
    token: config.githubToken,
    timeoutMs: 20_000,
    attempts: 3,
  });
  return { source: new GitHubSource(ref, client), kind: "github" };
}

export async function analyzeRepository(options: AnalyzeOptions): Promise<AnalysisResult> {
  if (options.replay && options.record) {
    throw new Error("--replay and --record cannot be used together.");
  }

  const started = Date.now();
  const { source, kind } = await createSource(options.source, options.config);
  const overview = await source.overview();
  options.onOverview?.(overview);

  let provider: ChatProvider;
  if (options.replay) {
    const transcript = await loadTranscript(options.replay);
    provider = new ReplayProvider(transcript, `replay:${basename(options.replay)}`);
  } else if (options.provider) {
    provider = options.provider;
  } else {
    provider = new OpenAiProvider({
      apiKey: options.config.apiKey ?? "",
      baseUrl: options.config.baseUrl,
      model: options.config.model,
      fallbackModel: options.config.fallbackModel,
      temperature: options.config.temperature,
      timeoutMs: options.config.requestTimeoutMs,
    });
  }

  const recorder = options.record ? new RecordingProvider(provider) : null;

  const result = await runAgent({
    source,
    overview,
    provider: recorder ?? provider,
    maxSteps: options.config.maxSteps,
    maxFileBytes: options.config.maxFileBytes,
    signal: options.signal,
    onEvent: options.onEvent,
  });

  if (recorder && options.record) {
    await recorder.save(options.record, {
      repo: `${overview.ref.owner}/${overview.ref.name}`,
      note: "Recorded by repo-doctor; replayed by the offline demo and tests.",
    });
  }

  const ref = `${overview.ref.owner}/${overview.ref.name}`;
  const meta: ReportMeta = {
    ref,
    url: overview.url,
    sourceLabel: sourceKindLabel(kind),
    model: result.model,
    modelCalls: result.modelCalls,
    toolCalls: result.toolCalls,
    durationMs: Date.now() - started,
    usage: result.usage,
  };

  return { ...result, meta, source, sourceKind: kind };
}

export { FixtureSource, LocalSource };
export type { Config };
