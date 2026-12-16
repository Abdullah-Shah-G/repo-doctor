import { readFile } from "node:fs/promises";
import { z } from "zod";

export const DEFAULT_BASE_URL = "https://api.groq.com/openai/v1";
export const DEFAULT_MODEL = "openai/gpt-oss-120b";
export const DEFAULT_FALLBACK_MODEL = "openai/gpt-oss-20b";
export const DEFAULT_CONFIG_FILE = "repo-doctor.config.json";

/**
 * Everything the tool needs to run. Flags beat environment variables, which beat
 * the config file, which beats these defaults.
 */
export const ConfigSchema = z.object({
  baseUrl: z.url().default(DEFAULT_BASE_URL),
  model: z.string().min(1).default(DEFAULT_MODEL),
  fallbackModel: z.string().min(1).default(DEFAULT_FALLBACK_MODEL),
  maxSteps: z.number().int().min(1).max(24).default(8),
  requestTimeoutMs: z.number().int().min(1_000).max(120_000).default(45_000),
  maxFileBytes: z.number().int().min(1_000).max(1_000_000).default(24_000),
  temperature: z.number().min(0).max(2).default(0.2),
  apiKey: z.string().min(1).optional(),
  githubToken: z.string().min(1).optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

/** The same shape, but every field optional: what a config file or a flag may say. */
export const PartialConfigSchema = z.object({
  baseUrl: z.url().optional(),
  model: z.string().min(1).optional(),
  fallbackModel: z.string().min(1).optional(),
  maxSteps: z.number().int().min(1).max(24).optional(),
  requestTimeoutMs: z.number().int().min(1_000).max(120_000).optional(),
  maxFileBytes: z.number().int().min(1_000).max(1_000_000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  apiKey: z.string().min(1).optional(),
  githubToken: z.string().min(1).optional(),
});

export type PartialConfig = z.infer<typeof PartialConfigSchema>;

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function formatIssues(error: z.ZodError, source: string): string {
  const lines = error.issues.map((issue) => {
    const where = issue.path.length ? issue.path.join(".") : "(root)";
    return `  - ${where}: ${issue.message}`;
  });

  return `${source} is not valid:\n${lines.join("\n")}`;
}

function defined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Partial<T>;
}

export async function readConfigFile(
  path: string | undefined,
): Promise<PartialConfig> {
  if (!path) {
    return {};
  }

  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && path === DEFAULT_CONFIG_FILE) {
      return {};
    }
    throw new ConfigError(`Cannot read config file ${path}: ${(error as Error).message}`);
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${path} is not valid JSON: ${(error as Error).message}`);
  }

  const parsed = PartialConfigSchema.safeParse(json);
  if (!parsed.success) {
    throw new ConfigError(formatIssues(parsed.error, path));
  }

  return parsed.data;
}

export function configFromEnv(env: NodeJS.ProcessEnv): PartialConfig {
  const raw = {
    apiKey: env.REPO_DOCTOR_API_KEY ?? env.GROQ_API_KEY ?? env.OPENAI_API_KEY,
    githubToken: env.GITHUB_TOKEN,
    baseUrl: env.REPO_DOCTOR_BASE_URL,
    model: env.REPO_DOCTOR_MODEL,
    fallbackModel: env.REPO_DOCTOR_FALLBACK_MODEL,
    maxSteps: env.REPO_DOCTOR_MAX_STEPS,
    requestTimeoutMs: env.REPO_DOCTOR_TIMEOUT_MS,
  };

  const numbers: PartialConfig = {};
  for (const key of ["maxSteps", "requestTimeoutMs"] as const) {
    const value = raw[key];
    if (value !== undefined && value !== "") {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) {
        throw new ConfigError(`${key} from the environment is not a number: ${value}`);
      }
      numbers[key] = parsed;
    }
  }

  const strings = defined({
    apiKey: raw.apiKey || undefined,
    githubToken: raw.githubToken || undefined,
    baseUrl: raw.baseUrl || undefined,
    model: raw.model || undefined,
    fallbackModel: raw.fallbackModel || undefined,
  });

  const merged = { ...strings, ...numbers };
  const parsed = PartialConfigSchema.safeParse(merged);
  if (!parsed.success) {
    throw new ConfigError(formatIssues(parsed.error, "the environment"));
  }

  return parsed.data;
}

export async function loadConfig(options: {
  file?: string | undefined;
  env?: NodeJS.ProcessEnv;
  flags?: PartialConfig;
}): Promise<Config> {
  const file = await readConfigFile(options.file ?? DEFAULT_CONFIG_FILE);
  const env = configFromEnv(options.env ?? process.env);
  const flags = defined(options.flags ?? {});

  const parsed = ConfigSchema.safeParse({ ...file, ...env, ...flags });
  if (!parsed.success) {
    throw new ConfigError(formatIssues(parsed.error, "the configuration"));
  }

  return parsed.data;
}
