# RAG service

Standalone Bun/Hono retrieval service. Build with `bun install --frozen-lockfile && bun run build`. It uses private PostgreSQL access for RAG data and calls Admin internal APIs (`ADMIN_API_URL`) with service credentials. Admin owns schema migrations; `db-bootstrap` only prepares the vector extension/schema.

A full ingestion with failed items records a partial run and returns HTTP 502 (`INGEST_PARTIAL`). Retry the same request with the same idempotency key. Only one retry can acquire the run at a time. A later failure or partial result allows another retry. The full export is read again, and revision checks protect previously indexed documents. A knowledge acknowledgement can be retried only for the same ready revision and content. Admin checks the revision again before updating its indexed flag.

Use a disposable loopback PostgreSQL database with `test` in its name and the Admin migrations applied. Replace the credential placeholders with percent-encoded test values, or supply the complete URL through a local secret manager. Run `RAG_REPOSITORY_TEST_DATABASE_URL='postgres://TEST_USER:TEST_PASSWORD@127.0.0.1:5432/portfolio_test' bun test`. Missing database configuration skips only the PostgreSQL-backed tests and prints a clear reason.

## Production configuration

The production image explicitly sets `APP_ENV=production` and `NODE_ENV=production`. Outside the image, a nonempty `APP_ENV` takes precedence, then `NODE_ENV`, then development. Previously an image with only `NODE_ENV=production` could run with development defaults. Verify the effective environment, service credentials, Admin configuration endpoint and provider slots before enabling traffic. In production, both the provider and agent configuration readers reject malformed responses and outages. A successful response with explicit null data signals initial setup. Only then can production use the environment model settings and `OPENAI_API_KEY`, if configured, along with initial agent defaults. Local development can also use environment settings during an outage. The separate legacy JEv key lookup remains available when Admin supplies no key. Never set the production stack to development to bypass a failed check.

## Ingestion compatibility

Deploy an Admin content exporter that supplies the stored, timezone-qualified `sourceRevision` for every item before enabling bulk ingestion. The single knowledge endpoint also exposes that field. Legacy responses can supply the same value as `updatedAt` when the field is absent. A caller can omit a revision for a refresh. A supplied revision must be a timestamp string, and deletes always require one. Missing or malformed export revisions stop the run before writes. Never synthesize a revision from the ingestion clock.

Each attempt renews its lease every minute. If renewal fails or a retry has taken over, the old attempt stops before additional writes and Admin acknowledgements. Repeating a key for a different operation returns 409. During an Admin-only rollback, pause dispatch and bulk or manual ingestion until the current exporter has been verified again.
