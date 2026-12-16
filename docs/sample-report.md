# repo-doctor report: local/example-repo

<demo/example-repo>

**12 findings:** 3 critical, 2 high, 4 medium, 3 low

notes-service is a small Express API with four dependencies, no tests, no CI and no lockfile. Two paths are exploitable as written: the admin route trusts an unverified JWT, and getUser interpolates the id into SQL. A committed .env and a hardcoded GitHub token mean those credentials should already be treated as leaked.

## Findings

### 1. [CRITICAL] Remove the committed .env and rotate its keys

- **Category:** security
- **Location:** `.env:2`
- **Effort:** small

**Evidence:** scan_secrets found a Stripe key at .env:2 and a JWT secret at .env:3, both committed to the repository.

**Recommendation:** Delete .env from the working tree and history, add it to .gitignore, rotate the Stripe and JWT credentials, and commit a .env.example with empty values.

### 2. [CRITICAL] Parameterize the user lookup query

- **Category:** security
- **Location:** `src/db.js:6`
- **Effort:** small

**Evidence:** The query is built with WHERE id = '${id}', so an id of ' OR '1'='1 returns every user.

**Recommendation:** Use client.query('SELECT id, email FROM users WHERE id = $1', [id]) and validate that id is a number or UUID before querying.

### 3. [CRITICAL] Verify the admin JWT instead of decoding it

- **Category:** security
- **Location:** `src/server.js:21`
- **Effort:** small

**Evidence:** jwt.decode(req.query.token) trusts the payload without checking the signature, so a caller can mint an admin token.

**Recommendation:** Use jwt.verify(token, process.env.JWT_SECRET) and reject invalid or expired tokens. Read the token from the Authorization header, not the query string, so it does not land in logs.

### 4. [HIGH] Move the GitHub token out of server.js

- **Category:** security
- **Location:** `src/server.js:6`
- **Effort:** small

**Evidence:** GITHUB_TOKEN is a hardcoded ghp_ token that is sent as a Bearer header in fetchRepo.

**Recommendation:** Read the token from process.env.GITHUB_TOKEN, rotate the current one, and add a startup check that fails if it is missing.

### 5. [HIGH] Upgrade jsonwebtoken from 8.5.1

- **Category:** dependencies
- **Location:** `package.json:12`
- **Effort:** small

**Evidence:** "jsonwebtoken": "8.5.1" is an exact pin to the 8.x line while 9.x is current.

**Recommendation:** Upgrade to jsonwebtoken 9.x and re-run the admin flow; the 8.x line has published advisories. Add a test for an expired token while you are there.

### 6. [MEDIUM] Replace the deprecated, wildcard request dependency

- **Category:** dependencies
- **Location:** `package.json:14`
- **Effort:** medium

**Evidence:** "request": "*" accepts any version and request has been deprecated since 2020.

**Recommendation:** Replace request with the built-in fetch (or undici). If it must stay, pin an exact version; a wildcard makes installs unreproducible.

### 7. [MEDIUM] Commit a lockfile

- **Category:** dependencies
- **Location:** repository-wide
- **Effort:** small

**Evidence:** FACTS reports lockfile: null while package.json declares four dependencies, so two installs can resolve differently.

**Recommendation:** Run npm install once, commit package-lock.json, and use npm ci in CI and deploys.

### 8. [MEDIUM] Handle rejected promises in the user route

- **Category:** correctness
- **Location:** `src/server.js:15`
- **Effort:** small

**Evidence:** The async handler awaits getUser with no try/catch and there is no error middleware, so a database error becomes an unhandled rejection.

**Recommendation:** Add an Express error middleware and forward errors (or use express-async-errors), returning 500 without leaking the database message.

### 9. [MEDIUM] Add tests for the exploitable paths

- **Category:** maintainability
- **Location:** repository-wide
- **Effort:** medium

**Evidence:** hasTests is false and package.json only defines a start script, so none of the auth or SQL code is exercised.

**Recommendation:** Add a runner (vitest or node:test) and cover getUser with an injection payload and the admin route with a forged token. Wire it to npm test.

### 10. [LOW] Add a CI workflow

- **Category:** ci
- **Location:** repository-wide
- **Effort:** small

**Evidence:** FACTS has hasCi: false and there is no .github/workflows directory.

**Recommendation:** Add a workflow that installs with npm ci, runs lint and tests, and fails on a high-severity repo-doctor report.

### 11. [LOW] Document setup, env vars and routes

- **Category:** docs
- **Location:** `README.md:3`
- **Effort:** small

**Evidence:** The README is a title and one sentence; it does not list DATABASE_URL, the two routes, or how to run the service.

**Recommendation:** Add prerequisites, the required env vars, the two routes, and a curl example. Move the production URL and license into their own sections.

### 12. [LOW] Add a license

- **Category:** docs
- **Location:** repository-wide
- **Effort:** small

**Evidence:** FACTS has hasLicense: false, so a reader has no legal permission to reuse the code.

**Recommendation:** Add an MIT (or chosen) LICENSE file and a license line in the README.

## Next steps

1. Rotate the Stripe, JWT and GitHub credentials, then remove .env from the repo and its history.
2. Replace jwt.decode with jwt.verify and parameterize the getUser query; add a test for a forged token and an injection payload.
3. Commit a lockfile and add a CI workflow that runs the tests on every push.

---

*local directory · 6 tool calls · 4 model calls · scripted-fixture · 179 ms*
