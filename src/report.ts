import { z } from "zod";

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export const CATEGORIES = [
  "security",
  "dependencies",
  "correctness",
  "performance",
  "maintainability",
  "docs",
  "ci",
] as const;
export const EFFORTS = ["small", "medium", "large"] as const;

export const SeveritySchema = z.enum(SEVERITIES);
export const CategorySchema = z.enum(CATEGORIES);
export const EffortSchema = z.enum(EFFORTS);

export const FindingSchema = z
  .object({
    id: z
      .string()
      .min(3)
      .max(64)
      .regex(
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
        "use a lowercase slug such as sql-injection-in-getuser",
      ),
    title: z.string().min(6).max(100),
    severity: SeveritySchema,
    category: CategorySchema,
    file: z.string().min(1).max(300).nullable(),
    line: z.number().int().positive().max(1_000_000).nullable(),
    evidence: z.string().min(8).max(400),
    recommendation: z.string().min(10).max(500),
    effort: EffortSchema,
  })
  .strict()
  .refine((finding) => !(finding.line !== null && finding.file === null), {
    message: "line needs a file",
    path: ["line"],
  });

export const ReportSchema = z
  .object({
    summary: z.string().min(20).max(900),
    findings: z.array(FindingSchema).max(20),
    nextSteps: z.array(z.string().min(5).max(240)).min(1).max(5),
  })
  .strict();

export type Severity = z.infer<typeof SeveritySchema>;
export type Category = z.infer<typeof CategorySchema>;
export type Effort = z.infer<typeof EffortSchema>;
export type Finding = z.infer<typeof FindingSchema>;
export type Report = z.infer<typeof ReportSchema>;

const RANK: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const CATEGORY_RANK: Record<Category, number> = {
  security: 0,
  dependencies: 1,
  correctness: 2,
  performance: 3,
  maintainability: 4,
  ci: 5,
  docs: 6,
};

export class ReportError extends Error {
  override name = "ReportError";

  constructor(
    message: string,
    readonly issues: string[],
  ) {
    super(message);
  }
}

export function severityRank(severity: Severity): number {
  return RANK[severity];
}

export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const bySeverity = severityRank(a.severity) - severityRank(b.severity);
    if (bySeverity !== 0) {
      return bySeverity;
    }
    const byCategory = CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category];
    if (byCategory !== 0) {
      return byCategory;
    }
    const byFile = (a.file ?? "\uffff").localeCompare(b.file ?? "\uffff");
    return byFile !== 0 ? byFile : a.id.localeCompare(b.id);
  });
}

export function countBySeverity(findings: Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const finding of findings) {
    counts[finding.severity] += 1;
  }
  return counts;
}

export function meetsThreshold(
  findings: Finding[],
  threshold: Severity | undefined,
): boolean {
  if (!threshold) {
    return false;
  }
  const limit = severityRank(threshold);
  return findings.some((finding) => severityRank(finding.severity) <= limit);
}

function issueLines(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length ? issue.path.join(".") : "(root)";
    return `${where}: ${issue.message}`;
  });
}

function stripFence(text: string): string {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  const match = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return match?.[1]?.trim() ?? trimmed;
}

function extractObject(text: string): string {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new ReportError("The model did not return a JSON object.", [
      "expected a JSON object with summary, findings and nextSteps",
    ]);
  }
  return text.slice(start, end + 1);
}

export type ReportContext = {
  /** Every file path the model was allowed to cite. */
  paths?: ReadonlySet<string> | readonly string[];
};

export function validateReport(value: unknown, context: ReportContext = {}): Report {
  const parsed = ReportSchema.safeParse(value);
  if (!parsed.success) {
    throw new ReportError(
      "The report does not match the schema.",
      issueLines(parsed.error),
    );
  }

  const issues: string[] = [];
  const seen = new Set<string>();
  for (const finding of parsed.data.findings) {
    if (seen.has(finding.id)) {
      issues.push(`findings: the id "${finding.id}" is used more than once`);
    }
    seen.add(finding.id);
  }

  if (context.paths) {
    const allowed = context.paths instanceof Set ? context.paths : new Set(context.paths);
    for (const finding of parsed.data.findings) {
      if (finding.file && !allowed.has(finding.file)) {
        issues.push(
          `findings.${finding.id}.file: "${finding.file}" is not a file in this repository`,
        );
      }
    }
  }

  if (issues.length > 0) {
    throw new ReportError("The report cites things that do not exist.", issues);
  }

  return {
    ...parsed.data,
    findings: sortFindings(parsed.data.findings),
  };
}

/** Parses the model's final message: a JSON object, fenced or bare. */
export function parseReportText(text: string, context: ReportContext = {}): Report {
  if (!text.trim()) {
    throw new ReportError("The model returned an empty final message.", [
      "expected a JSON object with summary, findings and nextSteps",
    ]);
  }

  const candidate = extractObject(stripFence(text));

  let json: unknown;
  try {
    json = JSON.parse(candidate);
  } catch (error) {
    throw new ReportError("The final message is not valid JSON.", [
      (error as Error).message,
    ]);
  }

  return validateReport(json, context);
}

export function reportJson(report: Report): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
