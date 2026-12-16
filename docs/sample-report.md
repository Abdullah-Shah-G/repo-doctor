# repo-doctor report: local/example-repo

<demo/example-repo>

**7 findings:** 2 critical, 2 high, 2 medium, 1 low

The repository is a tiny Express notes API with a few source files and a package manifest. It contains multiple critical security issues, including hard‑coded credentials and insecure authentication logic, plus a high‑risk SQL injection. Maintenance gaps such as missing lockfile, tests, CI and license further increase risk.

## Findings

### 1. [CRITICAL] Sensitive credentials committed in .env

- **Category:** security
- **Location:** `.env:2`
- **Effort:** small

**Evidence:** STRIPE_SECRET_KEY=sk_t***mple
JWT_SECRET=dev-***-use

**Recommendation:** Delete the .env file from the repository history, generate new secrets, and load them via environment variables in production. Add .env to .gitignore and consider a secret manager.

### 2. [CRITICAL] GitHub token hard‑coded in source code

- **Category:** security
- **Location:** `src/server.js:6`
- **Effort:** small

**Evidence:** const GITHUB_TOKEN = "ghp_***mple";

**Recommendation:** Remove the token from code, store it in environment variables (e.g., process.env.GITHUB_TOKEN), and rotate the compromised token immediately. Add .gitignore rules to prevent committing secrets.

### 3. [HIGH] SQL injection via string‑interpolated query in getUser

- **Category:** security
- **Location:** `src/db.js:6`
- **Effort:** small

**Evidence:** const result = await client.query(`SELECT * FROM users WHERE id = '${id}'`);

**Recommendation:** Use parameterized queries: client.query('SELECT * FROM users WHERE id = $1', [id]); This prevents injection attacks.

### 4. [HIGH] Admin endpoint trusts unverified JWT payload

- **Category:** security
- **Location:** `src/server.js:21`
- **Effort:** small

**Evidence:** const token = jwt.decode(req.query.token);
if (token.role === "admin") {

**Recommendation:** Replace jwt.decode with jwt.verify using the secret from JWT_SECRET, and validate token expiration and signature. Reject requests lacking a valid token.

### 5. [MEDIUM] Unpinned wildcard dependency on deprecated 'request' library

- **Category:** dependencies
- **Location:** `package.json:14`
- **Effort:** medium

**Evidence:** "request": "*"

**Recommendation:** Remove the 'request' package (it is deprecated) and replace it with a maintained alternative like 'node-fetch' or 'axios'. Pin the version to a specific semver range.

### 6. [MEDIUM] No lockfile committed, leading to nondeterministic installs

- **Category:** maintainability
- **Location:** repository-wide
- **Effort:** small

**Evidence:** Repository manifest reports lockfile: null

**Recommendation:** Generate and commit a package-lock.json (or yarn.lock) to lock dependency versions and improve reproducible builds.

### 7. [LOW] Repository lacks CI configuration, tests, and license file

- **Category:** ci
- **Location:** repository-wide
- **Effort:** medium

**Evidence:** hasCi: false, hasTests: false, hasLicense: false

**Recommendation:** Add a CI workflow (e.g., GitHub Actions) that runs linting and tests, create a test suite for API routes, and include an appropriate open‑source license.

## Next steps

1. Remove all hard‑coded credentials and rotate the exposed secrets.
2. Fix the SQL injection and admin token verification to properly validate inputs.
3. Add a lockfile, CI pipeline, tests, and a license to improve maintainability and security posture.

---

*local directory · 6 tool calls · 7 model calls · openai/gpt-oss-120b · 62 ms · 14,074 in / 2,294 out*
