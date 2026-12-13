import { afterAll, describe, expect, mock, spyOn, test } from "bun:test";
import * as admin from "./admin-client";
import * as embedding from "./embedding";
import * as repository from "./repository";
import { ingest } from "./ingest-service";
import postgres from "postgres";
import {
  createIngestionRun,
  hasReadyDocument,
  refreshIngestionRunLease,
  removeDocument,
  replaceDocument,
  updateIngestionRun,
} from "./repository";
import type { ChunkWritePayload } from "./types";

const testDatabaseUrl = process.env.RAG_REPOSITORY_TEST_DATABASE_URL;
let testSql: ReturnType<typeof postgres> | null = null;
const ingestionRunIds: string[] = [];

if (!testDatabaseUrl) {
  console.warn('Skipping PostgreSQL repository tests: RAG_REPOSITORY_TEST_DATABASE_URL is not set.');
}

if (testDatabaseUrl) {
  const url = new URL(testDatabaseUrl);
  const loopbackHosts = new Set(["localhost", "127.0.0.1", "::1"]);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const databaseName = decodeURIComponent(url.pathname.slice(1));
  if (!loopbackHosts.has(hostname) || !databaseName.includes("test")) {
    throw new Error(
      "RAG_REPOSITORY_TEST_DATABASE_URL must point to a loopback database with 'test' in its name",
    );
  }
  testSql = postgres(testDatabaseUrl, { max: 4 });
}

afterAll(async () => {
  if (testSql && ingestionRunIds.length > 0) {
    await testSql`DELETE FROM rag.ingestion_runs WHERE id = ANY(${testSql.array(ingestionRunIds)}::uuid[])`;
  }
  await testSql?.end();
});

const repositoryTests = testSql ? describe : describe.skip;

repositoryTests("RAG document replacement transaction", () => {
  function chunk(
    content: string,
    chunkIndex: number,
    dimension = 1536,
    chunkSourceRef = sourceRef,
  ): ChunkWritePayload {
    return {
      chunkIndex,
      content,
      tokenCount: 1,
      checksum: `${chunkIndex}`.padStart(64, "0"),
      embedding: Array.from({ length: dimension }, () => 0.1),
      metadata: {},
      visibility: "public",
      sourceType: "transaction-test",
      sourceRef: chunkSourceRef,
    };
  }

  const sourceRef = `transaction-test-${crypto.randomUUID()}`;
  const base = {
    sourceType: "transaction-test",
    sourceRef,
    title: "Transaction test",
    visibility: "public",
    sensitivity: "normal",
    storageKey: null,
    mimeType: "text/plain",
    tags: ["test"],
    metadata: {},
    contentExcerpt: "test",
    sourceRevision: "2099-12-12T00:00:00Z",
  };

  afterAll(async () => {
    await testSql!.unsafe(
      "DELETE FROM rag.documents WHERE source_type = $1 AND source_ref = $2",
      [base.sourceType, sourceRef],
    );
    await testSql!`
      DELETE FROM rag.documents
      WHERE source_type = ${base.sourceType} AND source_ref = ${`${sourceRef}-concurrent`}
    `;
  });

  test("rolls back document metadata and deleted chunks when a later insert fails", async () => {
    await replaceDocument(
      { ...base, contentHash: "old", chunks: [chunk("old chunk", 0)] },
      testSql!,
    );

    await expect(
      replaceDocument(
        {
          ...base,
          contentHash: "new",
          sourceRevision: "2099-12-12T00:00:01Z",
          chunks: [
            chunk("partially inserted replacement", 0),
            chunk("invalid dimension", 1, 1535),
          ],
        },
        testSql!,
      ),
    ).rejects.toThrow(/dimensions/i);

    const documents = await testSql!<{ content_hash: string }[]>`
      SELECT content_hash FROM rag.documents
      WHERE source_type = ${base.sourceType} AND source_ref = ${sourceRef}
    `;
    const chunks = await testSql!<{ content: string }[]>`
      SELECT content FROM rag.chunks
      WHERE source_type = ${base.sourceType} AND source_ref = ${sourceRef}
      ORDER BY chunk_index
    `;

    expect([...documents]).toEqual([{ content_hash: "old" }]);
    expect([...chunks]).toEqual([{ content: "old chunk" }]);
  });

  test("a delete received before the first insert keeps array tags on the tombstone", async () => {
    const missing = `${sourceRef}-absent`;
    try {
      for (const sourceRevision of ["infinity", "-infinity", "2026-12-13T00:00:00"]) {
        await expect(removeDocument({ sourceType: base.sourceType, sourceRef: missing, sourceRevision }, testSql!))
          .rejects.toThrow("requires a valid source revision");
      }
      const none = await testSql!`SELECT id FROM rag.documents WHERE source_type = ${base.sourceType} AND source_ref = ${missing}`;
      expect(none).toHaveLength(0);
      await removeDocument({ sourceType: base.sourceType, sourceRef: missing, sourceRevision: base.sourceRevision }, testSql!);
      const [row] = await testSql!`
        SELECT status, tags FROM rag.documents WHERE source_type = ${base.sourceType} AND source_ref = ${missing}
      `;
      expect(row).toMatchObject({ status: "deleted", tags: [] });
    } finally {
      await testSql!`DELETE FROM rag.documents WHERE source_type = ${base.sourceType} AND source_ref = ${missing}`;
    }
  });

  test("serializes concurrent replacements for a new source without mixing chunks", async () => {
    const concurrentSourceRef = `${sourceRef}-concurrent`;
    const writes = [
      {
        contentHash: "concurrent-a",
        sourceRevision: "2099-12-12T00:00:02Z",
        chunks: [chunk("a-0", 0, 1536, concurrentSourceRef), chunk("a-1", 1, 1536, concurrentSourceRef)],
      },
      {
        contentHash: "concurrent-b",
        sourceRevision: "2099-12-12T00:00:03Z",
        chunks: [chunk("b-0", 0, 1536, concurrentSourceRef), chunk("b-1", 1, 1536, concurrentSourceRef), chunk("b-2", 2, 1536, concurrentSourceRef)],
      },
    ];

    await Promise.all(
      writes.map((write) => replaceDocument({ ...base, sourceRef: concurrentSourceRef, ...write }, testSql!)),
    );

    const documents = await testSql!<{ content_hash: string }[]>`
      SELECT content_hash FROM rag.documents
      WHERE source_type = ${base.sourceType} AND source_ref = ${concurrentSourceRef}
    `;
    const chunks = await testSql!<{ content: string }[]>`
      SELECT content FROM rag.chunks
      WHERE source_type = ${base.sourceType} AND source_ref = ${concurrentSourceRef}
      ORDER BY chunk_index
    `;
    const winningWrite = writes.find((write) => write.contentHash === documents[0]?.content_hash);

    expect(winningWrite).toBeDefined();
    expect(chunks.map(({ content }) => content)).toEqual(
      winningWrite!.chunks.map(({ content }) => content),
    );
  });

  test("rejects stale revisions and keeps a tombstone after deletion", async () => {
    const revision1 = "2099-12-13T00:00:01Z";
    const revision2 = "2099-12-13T00:00:02Z";
    await replaceDocument({
      ...base,
      sourceRevision: revision2,
      contentHash: "newer",
      chunks: [chunk("newer content", 0)],
    }, testSql!);

    const stale = await replaceDocument({
      ...base,
      sourceRevision: revision1,
      contentHash: "older",
      chunks: [chunk("older content", 0)],
    }, testSql!);
    expect(stale).toBeNull();
    expect(await hasReadyDocument(base.sourceType, sourceRef, revision1, "older", testSql!)).toBe(false);
    expect(await hasReadyDocument(base.sourceType, sourceRef, revision2, "older", testSql!)).toBe(false);
    expect(await hasReadyDocument(base.sourceType, sourceRef, revision2, "newer", testSql!)).toBe(true);
    const chunksAfterStaleWrite = await testSql!<{ content: string }[]>`
      SELECT content FROM rag.chunks
      WHERE source_type = ${base.sourceType} AND source_ref = ${sourceRef}
      ORDER BY chunk_index
    `;
    expect(chunksAfterStaleWrite.map((row) => row.content)).toEqual(["newer content"]);

    await removeDocument({
      sourceType: base.sourceType,
      sourceRef,
      sourceRevision: "2099-12-13T00:00:03Z",
    }, testSql!);
    await expect(replaceDocument({
      ...base, sourceRevision: undefined as unknown as string, contentHash: "stale", chunks: [],
    }, testSql!)).rejects.toThrow("requires a valid source revision");
    const [tombstone] = await testSql!`
      SELECT tags FROM rag.documents WHERE source_type = ${base.sourceType} AND source_ref = ${sourceRef}
    `;
    expect(tombstone?.tags).toEqual([]);
    const staleAfterDelete = await replaceDocument({
      ...base,
      sourceRevision: revision2,
      contentHash: "newer",
      chunks: [chunk("newer content", 0)],
    }, testSql!);
    expect(staleAfterDelete).toBeNull();
    expect(await hasReadyDocument(base.sourceType, sourceRef, revision2, "newer", testSql!)).toBe(false);
    const chunksAfterStaleDeleteReplay = await testSql!<{ count: string }[]>`
      SELECT count(*)::text AS count FROM rag.chunks
      WHERE source_type = ${base.sourceType} AND source_ref = ${sourceRef}
    `;
    expect(chunksAfterStaleDeleteReplay[0]?.count).toBe("0");

    const rows = await testSql!<{ status: string; source_revision: string }[]>`
      SELECT status, source_revision FROM rag.documents
      WHERE source_type = ${base.sourceType} AND source_ref = ${sourceRef}
    `;
    const chunks = await testSql!<{ count: string }[]>`
      SELECT count(*)::text AS count FROM rag.chunks
      WHERE source_type = ${base.sourceType} AND source_ref = ${sourceRef}
    `;
    expect(rows[0]?.status).toBe("deleted");
    expect(new Date(rows[0]!.source_revision).toISOString()).toBe("2099-12-13T00:00:03.000Z");
    expect(chunks[0]?.count).toBe("0");
  });

  test("knowledge acknowledgement requires a ready, matching database row", async () => {
    const id = crypto.randomUUID();
    const rev = "2026-12-13T00:00:00.000Z";
    const doc = { id, filename: "match.md", content: "original", indexed: false, updatedAt: rev };
    const request = { type: "knowledge", documentId: id, sourceRevision: rev } as const;
    // Route every database operation through the loopback pool validated above.
    const read = repository.hasReadyDocument;
    const write = repository.replaceDocument;
    try {
      spyOn(repository, "createIngestionRun").mockResolvedValue({
        id: "run", status: "pending", attemptToken: "attempt", created: true, operationMatches: true,
      });
      spyOn(repository, "updateIngestionRun").mockResolvedValue(true);
      spyOn(repository, "replaceDocument").mockImplementation((p) => write(p, testSql!));
      spyOn(repository, "hasReadyDocument").mockImplementation((type, ref, revision, hash) =>
        read(type, ref, revision, hash, testSql!));
      spyOn(embedding, "embedTexts").mockResolvedValue([Array(1536).fill(0.1)]);
      const fetchDoc = spyOn(admin, "getKnowledgeDocById").mockResolvedValue(doc);
      const confirm = spyOn(admin, "markKnowledgeDocIndexed").mockResolvedValue(true);

      await ingest(request);
      expect(confirm).toHaveBeenCalledTimes(1);
      confirm.mockClear();
      fetchDoc.mockResolvedValueOnce({ ...doc, content: "changed at same revision" });
      await ingest(request);
      expect(confirm).not.toHaveBeenCalled();
      await ingest(request);
      expect(confirm).toHaveBeenCalledTimes(1);
      confirm.mockClear();
      await testSql!`
        UPDATE rag.documents SET source_revision = source_revision + interval '1 millisecond'
        WHERE source_type = 'knowledge' AND source_ref = ${id}
      `;
      await ingest(request);
      expect(confirm).not.toHaveBeenCalled();
      await removeDocument({ sourceType: "knowledge", sourceRef: id, sourceRevision: "2026-12-13T00:00:01Z" }, testSql!);
      await ingest(request);
      expect(confirm).not.toHaveBeenCalled();
    } finally {
      mock.restore();
      await testSql!`DELETE FROM rag.documents WHERE source_type = 'knowledge' AND source_ref = ${id}`;
    }
  });

  test("only one matching retry can reclaim a partial full ingestion", async () => {
    const key = `repository-partial:${crypto.randomUUID()}`;
    const claim = () => createIngestionRun("all", { type: "all" }, key, testSql!);
    const first = await claim();
    ingestionRunIds.push(first.id);
    expect(await updateIngestionRun(first.id, first.attemptToken!, {
      status: "partial", chunksWritten: 2, errorMessage: "blog failed",
    }, testSql!)).toBe(true);
    expect(await createIngestionRun("all", { type: "other" }, key, testSql!))
      .toMatchObject({ created: false, operationMatches: false });

    const retries = await Promise.all([claim(), claim()]);
    expect(retries.filter((run) => run.created)).toHaveLength(1);
    const winner = retries.find((run) => run.created)!;
    expect(winner).toMatchObject({ id: first.id, status: "pending" });
    expect(winner.attemptToken).not.toBe(first.attemptToken);
    const [row] = await testSql!`
      SELECT chunks_written, error_message, completed_at FROM rag.ingestion_runs WHERE id = ${first.id}
    `;
    expect(row).toMatchObject({ chunks_written: 0, error_message: null, completed_at: null });
    expect(await updateIngestionRun(first.id, first.attemptToken!, { status: "completed" }, testSql!)).toBe(false);
    expect(await updateIngestionRun(first.id, winner.attemptToken!, { status: "completed" }, testSql!)).toBe(true);
    expect(await claim()).toMatchObject({ created: false, status: "completed" });
  });

  test("deduplicates keys, recovers stale runs, and fences superseded attempts", async () => {
    const key = `repository-test:${crypto.randomUUID()}`;
    const first = await createIngestionRun("knowledge", { test: true }, key, testSql!);
    ingestionRunIds.push(first.id);
    const duplicate = await createIngestionRun("knowledge", { test: true }, key, testSql!);
    expect(first.created).toBe(true);
    expect(duplicate).toMatchObject({ id: first.id, status: "pending", attemptToken: null, created: false });
    const reusedKey = await createIngestionRun("project", { test: true }, key, testSql!);
    expect(reusedKey).toMatchObject({ id: first.id, created: false, operationMatches: false });

    expect(await updateIngestionRun(first.id, first.attemptToken!, { status: "failed", errorMessage: "retry me" }, testSql!)).toBe(true);
    const retry = await createIngestionRun("knowledge", { test: true }, key, testSql!);
    expect(retry).toMatchObject({ id: first.id, status: "pending", created: true });
    expect(retry.attemptToken).not.toBe(first.attemptToken);
    expect(await updateIngestionRun(first.id, first.attemptToken!, { status: "completed", chunksWritten: 1 }, testSql!)).toBe(false);
    expect(await updateIngestionRun(first.id, retry.attemptToken!, { status: "completed", chunksWritten: 1 }, testSql!)).toBe(true);
    const completed = await createIngestionRun("knowledge", { test: true }, key, testSql!);
    expect(completed).toMatchObject({ id: first.id, status: "completed", created: false });

    const staleKey = `repository-stale-test:${crypto.randomUUID()}`;
    const stale = await createIngestionRun("knowledge", { test: true }, staleKey, testSql!);
    ingestionRunIds.push(stale.id);
    await testSql!`
      UPDATE rag.ingestion_runs SET started_at = now() - interval '4 minutes' WHERE id = ${stale.id}
    `;
    expect(await refreshIngestionRunLease(stale.id, stale.attemptToken!, testSql!)).toBe(true);
    const active = await createIngestionRun("knowledge", { test: true }, staleKey, testSql!);
    expect(active).toMatchObject({ id: stale.id, status: "pending", attemptToken: null, created: false });
    await testSql!`
      UPDATE rag.ingestion_runs SET started_at = now() - interval '4 minutes' WHERE id = ${stale.id}
    `;
    const recovered = await createIngestionRun("knowledge", { test: true }, staleKey, testSql!);
    expect(recovered).toMatchObject({ id: stale.id, status: "pending", created: true });
    expect(recovered.attemptToken).not.toBe(stale.attemptToken);
    expect(await updateIngestionRun(stale.id, stale.attemptToken!, { status: "completed" }, testSql!)).toBe(false);
    expect(await updateIngestionRun(stale.id, recovered.attemptToken!, { status: "completed" }, testSql!)).toBe(true);
    expect(await refreshIngestionRunLease(stale.id, stale.attemptToken!, testSql!)).toBe(false);
  });
});
