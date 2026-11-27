# EFHAMNY Backend Integration Tests

## What the test command does

Run from the repository root:

```powershell
npm test --workspace server
```

The command runs the existing policy unit tests and the isolated Express API integration test. It:

1. Creates a uniquely named disposable directory under the operating system temporary directory, outside the project.
2. Copies only `prisma/schema.prisma` into that directory and runs `prisma db push --skip-generate` against a new SQLite file there. It does not run or modify a migration.
3. Starts the existing Express app in-process on an ephemeral localhost port with `NODE_ENV=test`, a temporary `DATABASE_URL`, and a temporary `UPLOAD_DIR`.
4. Skips loading `server/.env` in test mode. The test process receives only a small allowlist of OS variables plus explicit test settings; API keys from the developer environment are not inherited. The OpenAI key is a dummy test string.
5. Replaces `fetch` for the OpenAI API endpoint with a deterministic local mock and blocks every other outbound HTTP request. The API integration test uses synthetic account/message data and synthetic text uploads created inside the temporary upload directory.
6. Takes a SHA-256 integrity snapshot of both the requested `server/prisma/dev.db` path and `server/prisma/prisma/dev.db`, plus their SQLite journal/WAL sidecar paths, before and after the test run. The second path currently exists while `server/.env.example` sets `DATABASE_URL="file:./prisma/dev.db"`; both candidates are protected to avoid depending on relative-path resolution. The hashes are not printed. If a snapshot changes, the command fails.
7. Removes only the unique disposable directory it created. It does not read or enumerate files in `server/uploads/`.

The app bootstrap exports `app` and `prisma` for tests, skips `.env` loading in `NODE_ENV=test`, and does not call `listen()` in that mode. Normal development and production startup paths remain unchanged.

## Safety boundaries

- Never put a real database URL, API key, account, upload, or student data in the test environment.
- Do not run these tests while another process is actively writing to `server/prisma/dev.db`; the before/after integrity check may correctly fail if the development database changes concurrently.
- The integration test asserts its database and upload paths are under the temporary directory and different from both protected development database candidates and `server/uploads/`.
- The AI integration uses only the local OpenAI mock. A dummy key cannot authorize a provider request, and outbound requests other than localhost and the mocked endpoint are blocked.
- The temporary test database is initialized from the current Prisma schema, not the migration history. Migration testing remains separate and must use a disposable database.

## Migration-chain finding

As a safe pre-implementation probe, `prisma migrate deploy` was run against a uniquely named temporary database and failed on `20261118121330_init` with SQLite syntax error `near "no": syntax error`. The migration begins with a malformed `no/*` block (see `prisma/migrations/20261118121330_init/migration.sql`). No migration was run against `server/prisma/dev.db`, and no migration file was changed.

To keep integration setup usable without silently rewriting migration history, the test runner uses `db push` on a temporary copy of the current schema. This verifies application behavior against the schema, but **does not verify that migrations deploy successfully**. Correcting migration history is out of scope and requires separate review and approval.

An additional synthetic migration probe copied both migration directories and changed only the first `no/*` token in a temporary copy. The complete chain then applied to a fresh synthetic SQLite database. A separate data-mapping probe seeded two synthetic students and a conversation with a null owner between the first and second migrations; the second migration assigned that conversation to student ID 1 and generated placeholder emails for both legacy students. The migration source and project databases remained unchanged. Do not treat this probe as a migration fix or run the historical migration against user data.

## Latest verification

Latest run after the isolated attachment, API error-handling, and provider-selection changes:

- `npm test --workspace server` — passed, 10 tests total (1 isolated API integration test and 9 policy unit tests), 0 failed.
- Temporary SQLite schema setup via `prisma db push --skip-generate` — passed.
- Development DB integrity guard — passed; both candidate development DB paths and their checked SQLite journal/WAL sidecars were unchanged.
- `npm run typecheck --workspace server` — passed.
- `npm run typecheck --workspace web` — passed.
- `npm run build --workspace server` — passed.
- `npm run build --workspace web` — passed. Vite reports the existing production JavaScript chunk exceeds 500 kB; build still succeeds.
- No live AI provider, production database, real account, or real upload was used.

## Current coverage

The integration test verifies:

- Test mode has an isolated SQLite URL and temporary upload directory.
- Registration and session retrieval work using synthetic data; unauthenticated conversation access is rejected.
- The password hash is not returned in the public student response and is not stored as the submitted plaintext.
- Expired sessions are rejected and logout revokes the active session.
- The configured Android WebView origin (`https://localhost`) is accepted, while an untrusted browser origin is rejected before upload handling.
- A student's "studied" subject state does not appear for another student assigned to the same grade.
- An unsupported `AI_PROVIDER` value is rejected explicitly; it neither falls back to another provider nor persists an unserviceable user message.
- A mocked AI-provider failure returns a generic user-facing error without exposing provider response details.
- Synthetic uploads are written only under the temporary upload directory; the API does not expose storage paths or extracted document text.
- Invalid text-file signatures are rejected and their temporary files are removed.
- `/api/tutor` receives attachment IDs belonging to the selected conversation; extracted synthetic text reaches only the local mocked OpenAI endpoint.
- A second synthetic account cannot read, delete, or use another account's conversation attachment.
- Attachment deletion and conversation deletion clean up only their corresponding files in the temporary upload directory.
- Rejected asynchronous route failures return a generic server error instead of leaking internal details.
- `/api/tutor` receives a deterministic mocked OpenAI response and no external network request is made.
- The app writes test records to the temporary database.
- The runner checks the development database and sidecars are unchanged.

The current AI implementation applies a 60-second request timeout and disables Gemini SDK retries. The timeout behavior itself is not yet asserted with an integration test.

This remains a focused safety/integration harness, not a production certification. It does not yet test full CSRF protections, production CORS deployment behavior, provider failure/fallback policy, a real Android WebView session, upload parser robustness beyond basic signature validation, or retention/deletion policy. Those tests are required before the corresponding fixes or production readiness work.

