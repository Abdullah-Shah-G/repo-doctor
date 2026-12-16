import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli, type CliIo } from "../src/cli.js";
import { validateReport, type Report } from "../src/report.js";
import {
  demoDir,
  fixturesDir,
  loadExpectedReport,
  tempTree,
  type TempTree,
} from "./helpers.js";

let scratch: TempTree;
let emptyConfig: string;
let expected: Report;
const transcript = `${fixturesDir}/transcript.json`;

beforeAll(async () => {
  scratch = await tempTree({ "empty-config.json": "{}" });
  emptyConfig = scratch.path("empty-config.json");
  expected = await loadExpectedReport();
});

afterAll(async () => {
  await scratch.cleanup();
});

async function run(
  argv: string[],
  options: { env?: NodeJS.ProcessEnv; isTTY?: boolean } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const io: CliIo = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    env: options.env ?? {},
    isTTY: options.isTTY ?? false,
  };
  const code = await runCli(argv, io);
  return { code, stdout, stderr };
}

describe("runCli basics", () => {
  it("prints help and version on stdout", async () => {
    const help = await run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stderr).toBe("");
    expect(help.stdout).toContain("Usage:");
    expect(help.stdout).toContain("--replay <file>");
    expect(help.stdout).toContain("Exit codes: 0 report written, 1 analysis failed, 2 bad usage or config, 3 --fail-on hit.");

    const version = await run(["-v"]);
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("explains missing, repeated and conflicting sources", async () => {
    const noSource = await run(["--config", emptyConfig]);
    expect(noSource.code).toBe(2);
    expect(noSource.stderr).toContain("Give me a repository");
    expect(noSource.stderr).toContain("Usage:");

    const twoPositionals = await run(["a/b", "c/d", "--config", emptyConfig]);
    expect(twoPositionals.code).toBe(2);
    expect(twoPositionals.stderr).toContain("one repository");

    const twoSources = await run([
      "a/b",
      "--local",
      demoDir,
      "--config",
      emptyConfig,
    ]);
    expect(twoSources.code).toBe(2);
    expect(twoSources.stderr).toContain("Give me one source");

    const bothOffline = await run([
      "--local",
      demoDir,
      "--replay",
      transcript,
      "--record",
      scratch.path("out.json"),
      "--config",
      emptyConfig,
    ]);
    expect(bothOffline.code).toBe(2);
    expect(bothOffline.stderr).toContain("cannot be used together");
  });

  it("rejects bad flag values and unknown flags with exit 2", async () => {
    const cases: { argv: string[]; match: RegExp }[] = [
      { argv: ["--local", demoDir, "--format", "xml"], match: /--format must be/ },
      { argv: ["--local", demoDir, "--fail-on", "blocker"], match: /--fail-on must be/ },
      { argv: ["--local", demoDir, "--max-steps", "0"], match: /--max-steps needs a positive/ },
      { argv: ["--local", demoDir, "--timeout-ms", "abc"], match: /--timeout-ms needs a positive/ },
      { argv: ["--local", demoDir, "--nope"], match: /Unknown option/ },
    ];
    for (const item of cases) {
      const result = await run([...item.argv, "--config", emptyConfig]);
      expect(result.code, item.argv.join(" ")).toBe(2);
      expect(result.stderr).toMatch(item.match);
    }
  });

  it("refuses a live run without an API key and points at the offline demo", async () => {
    const result = await run(["--local", demoDir, "--config", emptyConfig]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("no API key");
    expect(result.stderr).toContain("--replay");
  });

  it("reports a missing or invalid config file with exit 2", async () => {
    const missing = await run([
      "--local",
      demoDir,
      "--replay",
      transcript,
      "--config",
      `${demoDir}/nope.json`,
    ]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("Cannot read config file");

    const bad = await tempTree({ "bad.json": "{ nope" });
    try {
      const invalid = await run([
        "--local",
        demoDir,
        "--replay",
        transcript,
        "--config",
        bad.path("bad.json"),
      ]);
      expect(invalid.code).toBe(2);
      expect(invalid.stderr).toContain("not valid JSON");
    } finally {
      await bad.cleanup();
    }
  });
});

describe("runCli offline analysis", () => {
  it("writes a validated JSON report to stdout and progress to stderr", async () => {
    const result = await run([
      "--local",
      demoDir,
      "--replay",
      transcript,
      "--config",
      emptyConfig,
      "--format",
      "json",
    ]);
    expect(result.code).toBe(0);
    const parsed = validateReport(JSON.parse(result.stdout), {
      paths: [".env", "package.json", "README.md", "src/db.js", "src/server.js"],
    });
    expect(parsed).toEqual(expected);
    expect(result.stderr).toContain("repo-doctor: analyzing");
    expect(result.stderr).toContain("repo-doctor: 5 files (JavaScript 2)");
    expect(result.stderr).toContain("model turn 1");
    expect(result.stderr).toContain("-> scan_secrets ... 5 files scanned, 3 hits");
    expect(result.stderr).not.toContain('{"limit":20}');
  });

  it("quiet suppresses progress and verbose shows tool arguments", async () => {
    const quiet = await run([
      "--local",
      demoDir,
      "--replay",
      transcript,
      "--config",
      emptyConfig,
      "--format",
      "json",
      "--quiet",
    ]);
    expect(quiet.code).toBe(0);
    expect(quiet.stderr).toBe("");
    expect(JSON.parse(quiet.stdout)).toMatchObject({ summary: expected.summary });

    const verbose = await run([
      "--local",
      demoDir,
      "--replay",
      transcript,
      "--config",
      emptyConfig,
      "--format",
      "json",
      "--verbose",
      "--quiet",
    ]);
    // --quiet wins over progress output even when --verbose is set.
    expect(verbose.stderr).toBe("");
    const loud = await run([
      "--local",
      demoDir,
      "--replay",
      transcript,
      "--config",
      emptyConfig,
      "--format",
      "json",
      "--verbose",
    ]);
    expect(loud.stderr).toContain('scan_secrets {"limit":20}');
    expect(loud.stderr).toContain('read_file {"path":"src/server.js"}');
  });

  it("renders pretty output without color unless attached to a TTY", async () => {
    const plain = await run([
      "--local",
      demoDir,
      "--replay",
      transcript,
      "--config",
      emptyConfig,
      "--quiet",
    ]);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toContain("repo-doctor  local/example-repo");
    expect(plain.stdout).toContain("12 findings: 3 critical, 2 high, 4 medium, 3 low");
    expect(plain.stdout).not.toContain("\x1b[");

    const colored = await run(
      ["--local", demoDir, "--replay", transcript, "--config", emptyConfig, "--quiet"],
      { isTTY: true },
    );
    expect(colored.stdout).toContain("\x1b[");
    const noColor = await run(
      [
        "--local",
        demoDir,
        "--replay",
        transcript,
        "--config",
        emptyConfig,
        "--quiet",
        "--no-color",
      ],
      { isTTY: true },
    );
    expect(noColor.stdout).not.toContain("\x1b[");
    const envNoColor = await run(
      ["--local", demoDir, "--replay", transcript, "--config", emptyConfig, "--quiet"],
      { isTTY: true, env: { NO_COLOR: "1" } },
    );
    expect(envNoColor.stdout).not.toContain("\x1b[");
  });

  it("writes markdown to --out instead of stdout", async () => {
    const tree = await tempTree({});
    try {
      const out = tree.path("report.md");
      const result = await run([
        "--local",
        demoDir,
        "--replay",
        transcript,
        "--config",
        emptyConfig,
        "--format",
        "markdown",
        "--out",
        out,
      ]);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(`repo-doctor: report written to ${out}`);
      const markdown = await readFile(out, "utf8");
      expect(markdown).toContain("# repo-doctor report: local/example-repo");
      expect(markdown).toContain("### 1. [CRITICAL] Remove the committed .env and rotate its keys");
    } finally {
      await tree.cleanup();
    }
  });

  it("exits 3 when --fail-on is hit, and 0 when it is not", async () => {
    const hit = await run([
      "--local",
      demoDir,
      "--replay",
      transcript,
      "--config",
      emptyConfig,
      "--format",
      "json",
      "--fail-on",
      "critical",
    ]);
    expect(hit.code).toBe(3);
    expect(JSON.parse(hit.stdout)).toMatchObject({ findings: expect.any(Array) });
    expect(hit.stderr).toContain("--fail-on critical was hit");

    const tree = await tempTree({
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
      const clean = await run([
        "--local",
        demoDir,
        "--replay",
        tree.path("clean.json"),
        "--config",
        emptyConfig,
        "--format",
        "json",
        "--fail-on",
        "critical",
        "--quiet",
      ]);
      expect(clean.code).toBe(0);
      expect(JSON.parse(clean.stdout).findings).toEqual([]);
    } finally {
      await tree.cleanup();
    }
  });

  it("analyzes a --fixture repository without touching the network", async () => {
    const tree = await tempTree({
      "repo.json": JSON.stringify({
        ref: { owner: "acme", name: "demo" },
        description: "Fixture repo",
        files: { "README.md": "# Demo\n" },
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
      const result = await run([
        "--fixture",
        tree.path("repo.json"),
        "--replay",
        tree.path("clean.json"),
        "--config",
        emptyConfig,
        "--format",
        "markdown",
        "--quiet",
      ]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("# repo-doctor report: acme/demo");
      expect(result.stdout).toContain("fixture · 0 tool calls");
    } finally {
      await tree.cleanup();
    }
  });

  it("exits 1 with a readable message when replay or the source fails", async () => {
    const tree = await tempTree({ "bad.json": "{ nope" });
    try {
      const badReplay = await run([
        "--local",
        demoDir,
        "--replay",
        tree.path("bad.json"),
        "--config",
        emptyConfig,
        "--quiet",
      ]);
      expect(badReplay.code).toBe(1);
      expect(badReplay.stderr).toContain("not valid JSON");
    } finally {
      await tree.cleanup();
    }

    const missingDir = await run([
      "--local",
      `${demoDir}/definitely-missing`,
      "--replay",
      transcript,
      "--config",
      emptyConfig,
      "--quiet",
    ]);
    expect(missingDir.code).toBe(1);
    expect(missingDir.stderr).toContain("no such directory");
  });
});
