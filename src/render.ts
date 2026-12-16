import type { Usage } from "./llm.js";
import {
  countBySeverity,
  reportJson,
  type Finding,
  type Report,
  type Severity,
} from "./report.js";

export type ReportMeta = {
  ref: string;
  url: string;
  sourceLabel: string;
  model: string;
  modelCalls: number;
  toolCalls: number;
  durationMs: number;
  usage: Usage;
};

export type ReportFormat = "pretty" | "json" | "markdown";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
};

const SEVERITY_COLOR: Record<Severity, string> = {
  critical: ANSI.red,
  high: ANSI.yellow,
  medium: ANSI.cyan,
  low: ANSI.gray,
};

function paint(text: string, color: string, enabled: boolean): string {
  return enabled ? `${color}${text}${ANSI.reset}` : text;
}

export function formatDuration(ms: number): string {
  return ms < 1_000 ? `${Math.round(ms)} ms` : `${(ms / 1_000).toFixed(1)} s`;
}

export function wrapText(text: string, width = 88, indent = ""): string {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > width && current) {
      lines.push(`${indent}${current}`);
      current = word;
    } else {
      current = candidate;
    }
  }

  if (current) {
    lines.push(`${indent}${current}`);
  }

  return lines.join("\n");
}

function findingLocation(finding: Finding): string {
  if (!finding.file) {
    return "repository-wide";
  }
  return finding.line ? `${finding.file}:${finding.line}` : finding.file;
}

function metaLine(meta: ReportMeta): string {
  const tokens =
    meta.usage.promptTokens + meta.usage.completionTokens > 0
      ? ` · ${meta.usage.promptTokens.toLocaleString("en-US")} in / ${meta.usage.completionTokens.toLocaleString("en-US")} out`
      : "";

  return [
    meta.sourceLabel,
    `${meta.toolCalls} tool calls`,
    `${meta.modelCalls} model calls`,
    meta.model,
    formatDuration(meta.durationMs) + tokens,
  ].join(" · ");
}

export function renderPretty(
  report: Report,
  meta: ReportMeta,
  options: { color?: boolean } = {},
): string {
  const color = options.color === true;
  const counts = countBySeverity(report.findings);
  const total = report.findings.length;
  const lines: string[] = [];

  const countText = (["critical", "high", "medium", "low"] as const)
    .filter((severity) => counts[severity] > 0)
    .map((severity) => paint(`${counts[severity]} ${severity}`, SEVERITY_COLOR[severity], color))
    .join(", ");

  lines.push(
    `${paint("repo-doctor", ANSI.bold, color)}  ${paint(meta.ref, ANSI.bold, color)}`,
  );
  lines.push(paint(meta.url, ANSI.dim, color));
  lines.push("");
  lines.push(`${total} findings${countText ? `: ${countText}` : ""}`);
  lines.push("");
  lines.push(paint("SUMMARY", ANSI.bold, color));
  lines.push(wrapText(report.summary));
  lines.push("");

  if (total > 0) {
    lines.push(paint("FINDINGS", ANSI.bold, color));
    report.findings.forEach((finding, index) => {
      const tag = paint(
        `[${finding.severity.toUpperCase()}]`,
        SEVERITY_COLOR[finding.severity],
        color,
      );
      lines.push(
        `${index + 1}. ${tag} ${paint(finding.title, ANSI.bold, color)}`,
      );
      lines.push(
        paint(
          `   ${finding.category} · ${findingLocation(finding)} · ${finding.effort} effort`,
          ANSI.dim,
          color,
        ),
      );
      lines.push(wrapText(`Evidence: ${finding.evidence}`, 88, "   "));
      lines.push(wrapText(`Fix: ${finding.recommendation}`, 88, "   "));
      lines.push("");
    });
  }

  lines.push(paint("NEXT STEPS", ANSI.bold, color));
  report.nextSteps.forEach((step, index) => {
    const wrapped = wrapText(step, 84, "   ");
    lines.push(`${index + 1}. ${wrapped.trimStart()}`);
  });
  lines.push("");
  lines.push(paint(metaLine(meta), ANSI.dim, color));

  return `${lines.join("\n")}\n`;
}

export function renderMarkdown(report: Report, meta: ReportMeta): string {
  const counts = countBySeverity(report.findings);
  const countText = (["critical", "high", "medium", "low"] as const)
    .filter((severity) => counts[severity] > 0)
    .map((severity) => `${counts[severity]} ${severity}`)
    .join(", ");

  const lines: string[] = [
    `# repo-doctor report: ${meta.ref}`,
    "",
    `<${meta.url}>`,
    "",
    `**${report.findings.length} findings${countText ? `:** ${countText}` : "**"}`,
    "",
    report.summary,
    "",
    "## Findings",
    "",
  ];

  if (report.findings.length === 0) {
    lines.push("No findings.", "");
  }

  report.findings.forEach((finding, index) => {
    lines.push(
      `### ${index + 1}. [${finding.severity.toUpperCase()}] ${finding.title}`,
      "",
      `- **Category:** ${finding.category}`,
      `- **Location:** ${finding.file ? `\`${findingLocation(finding)}\`` : "repository-wide"}`,
      `- **Effort:** ${finding.effort}`,
      "",
      `**Evidence:** ${finding.evidence}`,
      "",
      `**Recommendation:** ${finding.recommendation}`,
      "",
    );
  });

  lines.push("## Next steps", "");
  report.nextSteps.forEach((step, index) => {
    lines.push(`${index + 1}. ${step}`);
  });
  lines.push("", "---", "", `*${metaLine(meta)}*`, "");

  return lines.join("\n");
}

export function renderReport(
  report: Report,
  meta: ReportMeta,
  format: ReportFormat,
  options: { color?: boolean } = {},
): string {
  if (format === "json") {
    return reportJson(report);
  }
  if (format === "markdown") {
    return renderMarkdown(report, meta);
  }
  return renderPretty(report, meta, options);
}
