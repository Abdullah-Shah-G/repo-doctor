import { beforeAll, describe, expect, it } from "vitest";
import {
  ReportError,
  countBySeverity,
  meetsThreshold,
  parseReportText,
  reportJson,
  sortFindings,
  validateReport,
  type Report,
} from "../src/report.js";
import { loadExpectedReport } from "./helpers.js";

let expected: Report;

beforeAll(async () => {
  expected = await loadExpectedReport();
});

function withFindings(report: Report, findings: unknown[]): unknown {
  return { ...report, findings };
}

describe("validateReport", () => {
  it("accepts the fixture report and keeps it sorted", () => {
    const report = validateReport(expected);
    expect(report.findings).toHaveLength(12);
    expect(report.findings.map((finding) => finding.severity)).toEqual([
      "critical",
      "critical",
      "critical",
      "high",
      "high",
      "medium",
      "medium",
      "medium",
      "medium",
      "low",
      "low",
      "low",
    ]);
    expect(countBySeverity(report.findings)).toEqual({
      critical: 3,
      high: 2,
      medium: 4,
      low: 3,
    });
  });

  it("sorts by severity, then category priority, then file", () => {
    const reversed = [...expected.findings].reverse();
    const sorted = sortFindings(reversed);
    expect(sorted.map((finding) => finding.id)).toEqual(
      expected.findings.map((finding) => finding.id),
    );

    const highs = sorted.filter((finding) => finding.severity === "high");
    expect(highs.map((finding) => finding.category)).toEqual([
      "security",
      "dependencies",
    ]);
  });

  it("rejects a finding that cites a file outside the repository", () => {
    const bad = {
      ...expected,
      findings: [
        { ...expected.findings[0], file: "src/invented.js" },
      ],
    };
    const error = (() => {
      try {
        validateReport(bad, { paths: ["src/db.js", ".env"] });
        return null;
      } catch (caught) {
        return caught;
      }
    })();

    expect(error).toBeInstanceOf(ReportError);
    expect((error as ReportError).issues[0]).toContain("src/invented.js");
  });

  it("accepts paths as an array or a Set", () => {
    const paths = [".env", "src/db.js", "src/server.js", "package.json", "README.md"];
    expect(() => validateReport(expected, { paths })).not.toThrow();
    expect(() => validateReport(expected, { paths: new Set(paths) })).not.toThrow();
  });

  it("rejects duplicate ids", () => {
    const duplicate = withFindings(expected, [
      expected.findings[0],
      expected.findings[0],
    ]);
    const error = (() => {
      try {
        validateReport(duplicate);
        return null;
      } catch (caught) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(ReportError);
    expect((error as ReportError).issues[0]).toContain("used more than once");
  });

  it("rejects a line without a file", () => {
    const bad = withFindings(expected, [
      { ...expected.findings[0], file: null, line: 4 },
    ]);
    expect(() => validateReport(bad)).toThrow(/does not match the schema/);
  });

  it("rejects extra keys and broken enums", () => {
    const extra = withFindings(expected, [
      { ...expected.findings[0], confidence: 0.9 },
    ]);
    expect(() => validateReport(extra)).toThrow(/does not match the schema/);

    const severity = withFindings(expected, [
      { ...expected.findings[0], severity: "blocker" },
    ]);
    expect(() => validateReport(severity)).toThrow(/does not match the schema/);
  });

  it("requires at least one next step", () => {
    expect(() => validateReport({ ...expected, nextSteps: [] })).toThrow(
      /does not match the schema/,
    );
  });

  it("allows a report with no findings", () => {
    const clean = validateReport({
      summary: "A small, tidy repository with nothing worth changing today.",
      findings: [],
      nextSteps: ["Keep the tests green."],
    });
    expect(clean.findings).toEqual([]);
    expect(countBySeverity(clean.findings)).toEqual({
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
    });
  });
});

describe("parseReportText", () => {
  it("parses bare JSON", () => {
    expect(parseReportText(JSON.stringify(expected)).findings).toHaveLength(12);
  });

  it("parses a fenced JSON block", () => {
    const fenced = `\`\`\`json\n${JSON.stringify(expected, null, 2)}\n\`\`\``;
    expect(parseReportText(fenced).summary).toBe(expected.summary);
  });

  it("parses a JSON object surrounded by prose", () => {
    const text = `Here is the report:\n${JSON.stringify(expected)}\nThanks.`;
    expect(parseReportText(text).findings).toHaveLength(12);
  });

  it("explains invalid JSON", () => {
    expect(() => parseReportText("{ not json }")).toThrow(/not valid JSON/);
  });

  it("explains a reply that has no JSON object", () => {
    expect(() => parseReportText("I think the repo is fine.")).toThrow(
      /did not return a JSON object/,
    );
    expect(() => parseReportText("   ")).toThrow(/empty final message/);
  });

  it("rejects JSON that parses but does not match", () => {
    expect(() => parseReportText('{"summary":"short"}')).toThrow(
      /does not match the schema/,
    );
  });
});

describe("meetsThreshold and reportJson", () => {
  it("compares findings against a --fail-on threshold", () => {
    expect(meetsThreshold(expected.findings, undefined)).toBe(false);
    expect(meetsThreshold(expected.findings, "critical")).toBe(true);
    expect(meetsThreshold(expected.findings, "low")).toBe(true);

    const highOnly = expected.findings.filter(
      (finding) => finding.severity === "high",
    );
    expect(meetsThreshold(highOnly, "critical")).toBe(false);
    expect(meetsThreshold(highOnly, "high")).toBe(true);
  });

  it("serializes the report as parseable JSON with a trailing newline", () => {
    const text = reportJson(expected);
    expect(text.endsWith("\n")).toBe(true);
    expect(JSON.parse(text)).toEqual(expected);
  });
});
