# RAG service

Standalone Bun/Hono retrieval service. Build with `bun install --frozen-lockfile && bun run build`. It uses private PostgreSQL access for RAG data and calls Admin internal APIs (`ADMIN_API_URL`) with service credentials. Admin owns schema migrations; `db-bootstrap` only prepares the vector extension/schema.

Repository transaction tests use a disposable loopback PostgreSQL database named with `test` and its Admin migrations applied: `RAG_REPOSITORY_TEST_DATABASE_URL=postgres://.../portfolio_test bun test`. Missing database configuration skips only the PostgreSQL-backed tests and prints a clear reason.
