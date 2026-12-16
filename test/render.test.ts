import { beforeAll, describe, expect, it } from "vitest";
import {
  formatDuration,
  renderMarkdown,
  renderPretty,
  renderReport,
  wrapText,
  type ReportMeta,
} from "../src/render.js";
import { reportJson, type Report } from "../src/report.js";
import { loadExpectedReport } from "./helpers.js";

let report: Report;

const meta: ReportMeta = {
  ref: "local/example-repo",
  url: "C:/work/example-repo",
  sourceLabel: "local directory",
  model: "scripted-fixture",
  modelCalls: 4,
  toolCalls: 4,
  durationMs: 1_500,
  usage: { promptTokens: 1_234, completionTokens: 56 },
};

beforeAll(async () => {
  report = await loadExpectedReport();
});

describe("text helpers", () => {
  it("formats durations in ms under a second and seconds above", () => {
    expect(formatDuration(999)).toBe("999 ms");
    expect(formatDuration(1_000)).toBe("1.0 s");
    expect(formatDuration(1_500)).toBe("1.5 s");
  });

  it("wraps text at the requested width and indents every line", () => {
    const wrapped = wrapText("one two three four five six", 11, "  ");
    expect(wrapped.split("\n").every((line) => line.startsWith("  "))).toBe(true);
    expect(wrapped.replace(/\s+/g, " ").trim()).toBe("one two three four five six");
    expect(wrapped.split("\n").length).toBeGreaterThan(1);
  });
});

describe("renderPretty", () => {
  it("renders counts, summary, findings, next steps and metadata without color by default", () => {
    const text = renderPretty(report, meta);
    expect(text.endsWith("\n")).toBe(true);
    expect(text).toContain("repo-doctor  local/example-repo");
    expect(text).toContain("C:/work/example-repo");
    expect(text).toContain("12 findings: 3 critical, 2 high, 4 medium, 3 low");
    expect(text).toContain("SUMMARY");
    expect(text).toContain("12. [LOW] Add a license");
    expect(text).toContain("   docs · repository-wide · small effort");
    expect(text).toContain("security · .env:2 · small effort");
    expect(text).toContain("docs · README.md:3 · small effort");
    expect(text).toContain("Evidence: scan_secrets found a Stripe key");
    expect(text).toContain("Fix: Delete .env from the working tree");
    expect(text).toContain("NEXT STEPS");
    expect(text).toContain("1. Rotate the Stripe, JWT and GitHub credentials");
    expect(text).toContain(
      "local directory · 4 tool calls · 4 model calls · scripted-fixture · 1.5 s · 1,234 in / 56 out",
    );
    expect(text).not.toContain("\x1b[");
  });

  it("colors severities only when asked", () => {
    const text = renderPretty(report, meta, { color: true });
    expect(text).toContain("\x1b[31m[CRITICAL]\x1b[0m");
    expect(text).toContain("\x1b[33m[HIGH]\x1b[0m");
    expect(text).toContain("\x1b[36m[MEDIUM]\x1b[0m");
    expect(text).toContain("\x1b[90m[LOW]\x1b[0m");
  });

  it("handles a finding that names a file without a line", () => {
    const single: Report = {
      summary: "A short summary with enough characters to pass validation.",
      findings: [
        {
          id: "missing-line",
          title: "A finding at file level",
          severity: "low",
          category: "docs",
          file: "README.md",
          line: null,
          evidence: "The finding points to a file but not a line.",
          recommendation: "Point at a line when one is relevant.",
          effort: "small",
        },
      ],
      nextSteps: ["Keep going."],
    };
    const text = renderPretty(single, { ...meta, usage: { promptTokens: 0, completionTokens: 0 } });
    expect(text).toContain("1 findings: 1 low");
    expect(text).toContain("docs · README.md · small effort");
    expect(text).not.toContain(" in / ");
    expect(text).not.toContain("out");
  });

  it("renders a clean repository without a findings section", () => {
    const clean: Report = {
      summary: "This repository is small, tested and has nothing urgent to fix today.",
      findings: [],
      nextSteps: ["Keep the tests green."],
    };
    const text = renderPretty(clean, meta);
    expect(text).toContain("0 findings");
    expect(text).not.toContain("FINDINGS");
    expect(text).toContain("NEXT STEPS");
  });
});

describe("renderMarkdown", () => {
  it("renders headings, metadata and every finding", () => {
    const text = renderMarkdown(report, meta);
    expect(text.startsWith("# repo-doctor report: local/example-repo")).toBe(true);
    expect(text).toContain("<C:/work/example-repo>");
    expect(text).toContain("**12 findings:** 3 critical, 2 high, 4 medium, 3 low");
    expect(text).toContain("### 1. [CRITICAL] Remove the committed .env and rotate its keys");
    expect(text).toContain("- **Location:** `.env:2`");
    expect(text).toContain("- **Location:** `README.md:3`");
    expect(text).toContain("- **Location:** repository-wide");
    expect(text).toContain("## Next steps");
    expect(text).toContain("1. Rotate the Stripe, JWT and GitHub credentials");
    expect(text).toContain(
      "*local directory · 4 tool calls · 4 model calls · scripted-fixture · 1.5 s · 1,234 in / 56 out*",
    );
  });

  it("says so when there are no findings", () => {
    const text = renderMarkdown(
      {
        summary: "This repository is small, tested and has nothing urgent to fix today.",
        findings: [],
        nextSteps: ["Keep the tests green."],
      },
      meta,
    );
    expect(text).toContain("No findings.");
    expect(text).toContain("**0 findings**");
  });
});

describe("renderReport", () => {
  it("dispatches json, markdown and pretty output", () => {
    const json = renderReport(report, meta, "json");
    expect(json).toBe(reportJson(report));
    expect(JSON.parse(json)).toEqual(report);
    expect(json).not.toContain("toolCalls");

    expect(renderReport(report, meta, "markdown")).toContain("## Findings");
    expect(renderReport(report, meta, "pretty")).toContain("SUMMARY");
  });
});
