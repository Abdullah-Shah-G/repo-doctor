# repo-doctor

[![CI](https://github.com/Abdullah-Shah-G/repo-doctor/actions/workflows/ci.yml/badge.svg)](https://github.com/Abdullah-Shah-G/repo-doctor/actions/workflows/ci.yml)

Point it at a GitHub repository (or a local directory) and get a prioritized
refactor, security and dependency report — after an LLM agent has read the code
through schema-typed, read-only tools.

repo-doctor is not a chat wrapper. The model can only touch the repository through
five validated tools, must answer with a strict JSON report validated by
[zod](https://zod.dev), and gets at most two repair turns if that JSON is wrong.
The provider layer adds per-request timeouts, retries with backoff and a fallback
model. Runs can be recorded and replayed offline, which is how the tests and the
demo work with no API key and no network.

## Quick start

From a checkout (Node 22 or newer):

```bash
npm install
npm run build

# 1. Offline demo: no API key, no network. Uses the deliberately unhealthy
#    demo/example-repo with a checked-in replay transcript.
npm run demo

# 2. Live analysis of a public GitHub repository (needs a model key):
export REPO_DOCTOR_API_KEY=your-key        # or GROQ_API_KEY / OPENAI_API_KEY
node dist/cli.js Abdullah-Shah-G/recall

# Or copy .env.example to .env, paste the key there (it is gitignored), and run:
node --env-file=.env dist/cli.js Abdullah-Shah-G/recall

# After `npm link`, a global install, or an npm release:
repo-doctor Abdullah-Shah-G/recall
npx repo-doctor Abdullah-Shah-G/recall
```

The default provider is Groq (`https://api.groq.com/openai/v1`,
`openai/gpt-oss-120b`, fallback `openai/gpt-oss-20b`). Any OpenAI-compatible
endpoint works with `--base-url` and `--model`.

The offline demo writes this terminal report:

```text
repo-doctor  local/example-repo
demo/example-repo

7 findings: 2 critical, 2 high, 2 medium, 1 low

SUMMARY
The repository is a tiny Express notes API with a few source files and a package
manifest. It contains multiple critical security issues, including hard-coded
credentials and insecure authentication logic, plus a high-risk SQL injection.
Maintenance gaps such as missing lockfile, tests, CI and license further increase risk.

FINDINGS
1. [CRITICAL] Sensitive credentials committed in .env
...
```

The full Markdown version is checked in at
[docs/sample-report.md](docs/sample-report.md). It contains 7 findings against the
five-file Express app in [demo/example-repo](demo/example-repo), replayed from the
genuine recording in `test/fixtures/recorded-transcript.json`.

## What you get

- **A prioritized report** in pretty terminal output, Markdown or pure JSON:
  `summary`, up to 20 `findings` (`id`, `title`, `severity`, `category`, `file`,
  `line`, `evidence`, `recommendation`, `effort`), and 1–5 `nextSteps`.
- **Evidence with locations**: every `file` must exist in the repository tree,
  every `line` must be a positive integer, and findings are sorted by severity
  (`critical` → `low`), then category priority, then file. IDs must be unique.
- **A bounded agent loop**: at most `maxSteps` tool-using turns (default 8), then a
  forced final answer with tools disabled. Invalid JSON or a report that cites a
  file outside the tree gets a repair message, at most twice.
- **Five read-only typed tools** (see [Tools](#tools)): list files, read numbered
  slices, literal search, masked secret scan, and dependency manifest parsing.
- **Deterministic facts sheet**: file count, size, languages, top-level entries,
  manifest/lockfile, README/license/CI/tests/Dockerfile/.env presence, and a sorted
  file tree are computed before the model starts, so it spends turns on real
  inspection instead of guessing repository shape.
- **A reliable provider layer**: `AbortSignal.timeout` per request, retries for
  network errors, timeouts, 5xx, 429 (honoring `Retry-After` and `try again in …`
  hints) and provider-rejected tool calls, a default fallback model
  (`openai/gpt-oss-20b`) for non-auth failures, typed error codes (including a
  clear `too_large` diagnostic for 413s), and CLI hints for fixing each one.
- **Record / replay** for deterministic tests and demos, plus an optional MCP
  stdio server so other agents can call `repo_doctor` as a tool.

## How it works

```text
GitHub URL  /  --local dir  /  --fixture repo.json
               |
               v
         RepoSource  (GitHub REST with retries, filesystem walk, in-memory fixture)
               |
               |  deterministic facts + file tree
               v
         agent loop (default maxSteps = 8)
           model --tool calls--> zod-validate args --> run read-only tool
             ^                                             |
             +--------------- tool result JSON <-----------+
           no tool calls -> final assistant message
               |
               v
         parseReportText:
           extract JSON object -> zod strict schema
           -> unique ids -> cited paths exist in tree
           -> sort findings
               |  failure? send the issues back, up to 2 repair turns
               v
         pretty / markdown / json  (+ optional --out file)
```

The model is told never to reproduce a credential, and it is not trusted to
remember that: `read_file`, `search_code` and `scan_secrets` all mask credential-like
values (`sk_t***mple`, `ghp_***mple`) before the text reaches the model. Tests assert
the raw fake secrets never appear in tool output, reports or the recorded transcript.

## Tools

| Tool | Arguments (zod, strict) | What it does |
| --- | --- | --- |
| `list_files` | `prefix?`, `pattern?`, `limit?` (1–200) | Lists blob paths and sizes, filtered by directory prefix and shell-style `*` / `?` glob. |
| `read_file` | `path`, `startLine?`, `endLine?` | Reads a text file with line numbers, up to 80 lines per call, and masks credential-like values. Rejects binaries, directories, paths outside the repo, and files over 1 MB. |
| `search_code` | `query` (2–120 chars), `limit?` (1–60) | Case-insensitive literal search returning `{ path, line, text }` (with secrets masked). On GitHub this needs `GITHUB_TOKEN`; without it the tool returns a clear error telling the model to use `list_files` + `read_file`. |
| `scan_secrets` | `limit?` (1–100), `prefix?` | Scans text files for GitHub/Stripe/OpenAI-style keys, AWS/Google/Slack tokens, private-key headers and assigned secrets. Values are masked (`ghp_***mple`); lockfiles and maps are skipped. |
| `list_dependencies` | `path?` | Parses `package.json`, `requirements*.txt`, `go.mod` or `Cargo.toml`, returning each dependency with its spec, section and whether the spec is loose (`*`, `latest`, URLs, missing). Also reports npm scripts and whether a `test` script exists. |

Tool arguments are validated with zod again at execution time (the JSON schema sent
to the model is generated from the same zod schema). Unknown tools, bad arguments
or non-JSON arguments become `{ ok: false, error }` tool results instead of
crashing the run.

## CLI reference

```text
repo-doctor <owner/name | github-url> [options]
repo-doctor --local <directory> [options]
repo-doctor --fixture <repo.json> [options]
```

| Flag | Meaning |
| --- | --- |
| `--local <dir>` | Analyze a directory on this machine. Skips `node_modules`, `dist`, `.git`, caches and similar directories. |
| `--fixture <file>` | Analyze an in-memory repository from JSON: `{ ref?, description?, files: { "path": "text" } }`. |
| `--config <file>` | Config file (default `repo-doctor.config.json`; a missing default is ignored). |
| `--replay <file>` | Replay a recorded transcript instead of calling a model. Needs no API key. |
| `--record <file>` | Save a live run as a transcript that `--replay` can replay. |
| `--format <pretty\|json\|markdown>` | Output format (default `pretty`). `--format json` prints only the report. |
| `--out <file>` | Write the rendered report to a file instead of stdout. |
| `--fail-on <severity>` | Exit `3` if any finding is at or above the given severity. |
| `--no-color` | Disable ANSI colors (also respects `NO_COLOR` and non-TTY stdout). |
| `--quiet`, `--verbose` | Suppress / expand progress lines on stderr. |
| `--model`, `--fallback-model`, `--base-url`, `--max-steps`, `--timeout-ms` | Override model settings. |
| `-h`, `--help`, `-v`, `--version` | Usage / version. |

**Exit codes:** `0` report written · `1` analysis failed · `2` bad usage or config ·
`3` `--fail-on` threshold hit.

**Environment variables** (see [.env.example](.env.example); repo-doctor does not
auto-load `.env` files — use your shell or `node --env-file=.env dist/cli.js`):

| Variable | Purpose |
| --- | --- |
| `REPO_DOCTOR_API_KEY` (then `GROQ_API_KEY`, `OPENAI_API_KEY`) | Model key for live runs. Keys are never accepted as flags. |
| `GITHUB_TOKEN` | Raises GitHub's API limit (60 → 5,000 requests/hour) and enables `search_code` and private repositories. |
| `REPO_DOCTOR_BASE_URL`, `REPO_DOCTOR_MODEL`, `REPO_DOCTOR_FALLBACK_MODEL` | Provider overrides. |
| `REPO_DOCTOR_MAX_STEPS`, `REPO_DOCTOR_TIMEOUT_MS` | Agent / request limits. |

**Config precedence:** flags > environment variables > config file > defaults.
A [repo-doctor.config.example.json](repo-doctor.config.example.json) is checked in.
The API key and GitHub token are only read from the environment or the config file
(which is gitignored); they cannot be passed as CLI arguments where they would end
up in shell history.

## Report schema

The model's final message must be one JSON object (bare, fenced or surrounded by
prose is accepted by the extractor) that matches this strict schema — extra keys
are rejected:

```ts
type Report = {
  summary: string;              // 20–900 chars
  findings: Array<{             // 0–20 findings
    id: string;                 // lowercase slug, unique, 3–64 chars
    title: string;              // 6–100 chars
    severity: "critical" | "high" | "medium" | "low";
    category:
      | "security" | "dependencies" | "correctness"
      | "performance" | "maintainability" | "docs" | "ci";
    file: string | null;        // must be a blob path in the repo tree
    line: number | null;        // positive int; line requires a file
    evidence: string;           // 8–400 chars
    recommendation: string;     // 10–500 chars
    effort: "small" | "medium" | "large";
  }>;
  nextSteps: string[];          // 1–5 items, 5–240 chars each
};
```

After schema validation the report is checked again for duplicate IDs and for
`file` paths that are not in the repository overview. Findings are then sorted:
severity, category priority (`security`, `dependencies`, `correctness`,
`performance`, `maintainability`, `ci`, `docs`), file path (`null` last), ID. If
validation fails, the issues are sent back to the model as a repair turn, up to
two times.

## Offline demo, fixtures and tests

- **`npm run demo`** runs the full CLI against [demo/example-repo](demo/example-repo)
  using [test/fixtures/recorded-transcript.json](test/fixtures/recorded-transcript.json)
  and needs no key or network. `npm run demo:markdown` regenerates
  [docs/sample-report.md](docs/sample-report.md).
- **Genuine recording:** `recorded-transcript.json` is a real Groq run of
  `openai/gpt-oss-120b` against the demo fixture on 2026-12-16, captured with
  `--record` (7 model responses, 6 tool calls). Replaying it runs the real agent
  loop and tools against the fixture without calling a model, and the checked-in
  transcript contains only masked secret values. To record a fresh one with your key:

  ```bash
  export REPO_DOCTOR_API_KEY=your-key
  node dist/cli.js --local demo/example-repo --record docs/recorded-demo.json
  node dist/cli.js --local demo/example-repo --replay docs/recorded-demo.json
  ```

- **Deterministic test fixture:** [test/fixtures/transcript.json](test/fixtures/transcript.json)
  is hand-authored/scripted (`model: "scripted-fixture"`), not a model recording. It
  drives the unit tests that assert the exact 12-finding report shape, severity
  sorting and rendering. Keeping it separate from the genuine recording gives both
  honest live evidence and stable regression assertions.
- **[demo/example-repo](demo/example-repo) is deliberately unhealthy test data.**
  Its `.env` and tokens are obvious placeholders (`sk_test_example...`,
  `ghp_example...`), not working credentials. Don't copy any of it into real code.
  See [demo/README.md](demo/README.md).
- **`npm test`** runs 154 tests in 13 files completely offline. Network calls are
  faked at the `fetch` boundary, model calls are scripted or replayed (including the
  genuine recorded transcript), and the CLI and MCP server are exercised in-process
  with captured I/O. CI runs typecheck, lint, build and tests on Node 22 and 24.

Project layout:

```text
src/
  cli.ts        argument parsing, progress, exit codes, output files
  index.ts      analyzeRepository orchestration (shared by CLI and MCP)
  agent.ts      system prompt, facts sheet, tool loop, repair turns
  tools.ts      the five zod-typed tools and secret/manifest parsing
  report.ts     strict report schema, JSON extraction, integrity, sorting
  llm.ts        OpenAI-compatible provider: timeouts, retries, fallback
  github.ts     GitHub REST client/source with retry and rate-limit handling
  local.ts      local directory and in-memory fixture sources
  replay.ts     transcript format, replay provider, recording provider
  render.ts     pretty / markdown / json renderers
  mcp.ts        stdio MCP server exposing repo_doctor
  config.ts     config schema, env/file/flag precedence
  repo.ts       owner/name and GitHub URL parsing
  source.ts     source interface, deterministic file-tree summary, globs
test/           154 offline tests + scripted and genuine-recorded fixtures
demo/           the deliberately insecure fixture repository
docs/           generated sample report
```

## MCP server

`repo-doctor-mcp` is a dependency-free stdio JSON-RPC server implementing the MCP
methods `initialize`, `notifications/initialized`, `ping`, `tools/list` and
`tools/call`. It exposes one read-only tool, `repo_doctor`:

```json
{
  "repo": "Abdullah-Shah-G/recall",
  "format": "markdown"
}
```

Provide either `repo` (`owner/name` or a GitHub URL) or `local` (an absolute path
to a directory on the machine running the server), never both. `format` is
`"markdown"` (default), `"pretty"` or `"json"`.

The response includes the rendered report as text content and the validated report
object as `structuredContent`. Example client configuration (use an absolute path
to the built server, or `repo-doctor-mcp` after `npm link` / a global install):

```json
{
  "mcpServers": {
    "repo-doctor": {
      "command": "node",
      "args": ["/absolute/path/to/repo-doctor/dist/mcp.js"],
      "env": {
        "REPO_DOCTOR_API_KEY": "your-key",
        "GITHUB_TOKEN": "optional"
      }
    }
  }
}
```

The server needs a model key in its own environment and has no authentication of
its own; keep it as a local stdio server, not a public network service.

## Limits and non-goals

- **Structural validation is not factual truth.** The schema and integrity checks
  guarantee a well-formed report with real paths and unique IDs; they cannot prove
  the model's wording or severity is correct. Read the evidence before acting.
- **Live coverage:** the recorded transcript covers the local demo fixture, and a
  full live GitHub audit was attempted with `GITHUB_TOKEN`. GitHub retrieval
  (tree, file contents, dependency parsing) worked, but the complete model run did
  not finish on Groq's free tier for a 24-file repository because of its 8,000
  tokens-per-minute limit; retries, fallback and context compaction are in place,
  and a paid tier or another OpenAI-compatible endpoint is recommended for larger
  repos. Model outputs are only as good as the chosen model.
- **Free-tier limits:** Groq's 8,000 TPM limit can make a multi-step audit slow.
  repo-doctor reads at most 80 lines per `read_file` call, compacts older tool
  results once they exceed ~14,000 characters, honors `Retry-After` / `try again
  in …` hints, retries 429s, and falls back to `openai/gpt-oss-20b`; 413s surface
  as a clear `too_large` error with a hint to raise the tier or lower `--max-steps`.
- **Read-only static inspection.** No code is executed, no packages are installed,
  no vulnerability database is queried. `list_dependencies` reports specs and loose
  pins, not CVEs.
- **Secret scanning is pattern-based and masked.** It skips large files, lockfiles
  and binary files, and it may miss novel token formats. It is a first pass, not a
  replacement for dedicated secret scanning or SAST/SCA tools.
- **GitHub limits:** the tree API can mark a huge repository as truncated
  (`treeTruncated` is passed to the model), `search_code` requires `GITHUB_TOKEN`
  and returns GitHub's code-search fragments without line numbers, and GitHub code
  search results are capped by `per_page`/`limit`.
- **Local limits:** up to 5,000 tree files per walk, 1 MB per file read, 200 KB per
  searched file (1,500 text files per search), 80 lines per `read_file` call, a
  12,000-character tool-result cap, and history compaction once tool results cross
  14,000 characters.
- **MCP surface is intentionally small:** stdio only, one tool, no resources,
  prompts or auth.

## License

[MIT](LICENSE)
