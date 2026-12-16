import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_BASE_URL,
  DEFAULT_CONFIG_FILE,
  DEFAULT_FALLBACK_MODEL,
  DEFAULT_MODEL,
  configFromEnv,
  loadConfig,
  readConfigFile,
} from "../src/config.js";
import { tempFile } from "./helpers.js";

async function configFile(value: unknown): Promise<{ path: string; cleanup: () => Promise<void> }> {
  return tempFile("repo-doctor.config.json", JSON.stringify(value));
}

describe("config", () => {
  it("uses the documented defaults", async () => {
    const file = await configFile({});
    try {
      const config = await loadConfig({ file: file.path, env: {} });
      expect(config.baseUrl).toBe(DEFAULT_BASE_URL);
      expect(config.model).toBe(DEFAULT_MODEL);
      expect(config.fallbackModel).toBe(DEFAULT_FALLBACK_MODEL);
      expect(config.maxSteps).toBe(8);
      expect(config.requestTimeoutMs).toBe(45_000);
      expect(config.maxFileBytes).toBe(24_000);
      expect(config.temperature).toBe(0.2);
      expect(config.apiKey).toBeUndefined();
    } finally {
      await file.cleanup();
    }
  });

  it("lets flags beat environment variables, and the environment beat the file", async () => {
    const file = await configFile({
      model: "file-model",
      maxSteps: 4,
      temperature: 0.5,
    });
    try {
      const config = await loadConfig({
        file: file.path,
        env: {
          REPO_DOCTOR_MODEL: "env-model",
          REPO_DOCTOR_TIMEOUT_MS: "5000",
          GROQ_API_KEY: "env-key",
        },
        flags: { model: "flag-model" },
      });
      expect(config.model).toBe("flag-model");
      expect(config.maxSteps).toBe(4);
      expect(config.temperature).toBe(0.5);
      expect(config.requestTimeoutMs).toBe(5_000);
      expect(config.apiKey).toBe("env-key");
    } finally {
      await file.cleanup();
    }
  });

  it("prefers REPO_DOCTOR_API_KEY over GROQ_API_KEY and OPENAI_API_KEY", () => {
    const config = configFromEnv({
      REPO_DOCTOR_API_KEY: "first",
      GROQ_API_KEY: "second",
      OPENAI_API_KEY: "third",
    });
    expect(config.apiKey).toBe("first");

    const groq = configFromEnv({ GROQ_API_KEY: "groq", OPENAI_API_KEY: "openai" });
    expect(groq.apiKey).toBe("groq");
  });

  it("reads the GitHub token and model overrides from the environment", () => {
    const config = configFromEnv({
      GITHUB_TOKEN: "gh-token",
      REPO_DOCTOR_BASE_URL: "https://example.test/v1",
      REPO_DOCTOR_FALLBACK_MODEL: "fallback",
      REPO_DOCTOR_MAX_STEPS: "3",
    });
    expect(config.githubToken).toBe("gh-token");
    expect(config.baseUrl).toBe("https://example.test/v1");
    expect(config.fallbackModel).toBe("fallback");
    expect(config.maxSteps).toBe(3);
  });

  it("rejects a config file that is not JSON", async () => {
    const file = await tempFile("repo-doctor.config.json", "{ nope");
    try {
      await expect(loadConfig({ file: file.path, env: {} })).rejects.toThrow(
        /is not valid JSON/,
      );
    } finally {
      await file.cleanup();
    }
  });

  it("rejects invalid values and names the field", async () => {
    const file = await configFile({ maxSteps: 0, baseUrl: "not-a-url" });
    try {
      const error = await loadConfig({ file: file.path, env: {} }).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).toContain("maxSteps");
      expect((error as Error).message).toContain("baseUrl");
    } finally {
      await file.cleanup();
    }
  });

  it("rejects a non-numeric environment value", () => {
    expect(() => configFromEnv({ REPO_DOCTOR_MAX_STEPS: "lots" })).toThrow(
      /not a number/,
    );
  });

  it("rejects an explicit config file that is missing", async () => {
    await expect(readConfigFile("/definitely/not/here.json")).rejects.toThrow(
      /Cannot read config file/,
    );
  });

  it.skipIf(existsSync(DEFAULT_CONFIG_FILE))(
    "does not fail when the default config file is absent",
    async () => {
      await expect(readConfigFile(DEFAULT_CONFIG_FILE)).resolves.toEqual({});
    },
  );
});
