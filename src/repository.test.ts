import { afterAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { replaceDocument } from "./repository";
import type { ChunkWritePayload } from "./types";

const testDatabaseUrl = process.env.RAG_REPOSITORY_TEST_DATABASE_URL;
let testSql: ReturnType<typeof postgres> | null = null;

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
  await testSql?.end();
});

const repositoryTests = testSql ? describe : describe.skip;

repositoryTests("RAG document replacement transaction", () => {
  function chunk(content: string, chunkIndex: number, dimension = 1536): ChunkWritePayload {
    return {
      chunkIndex,
      content,
      tokenCount: 1,
      checksum: `${chunkIndex}`.padStart(64, "0"),
      embedding: Array.from({ length: dimension }, () => 0.1),
      metadata: {},
      visibility: "public",
      sourceType: "transaction-test",
      sourceRef,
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
  };

  afterAll(async () => {
    await testSql!.unsafe(
      "DELETE FROM rag.documents WHERE source_type = $1 AND source_ref = $2",
      [base.sourceType, sourceRef],
    );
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
          chunks: [
            chunk("partially inserted replacement", 0),
            chunk("invalid dimension", 1, 1535),
          ],
        },
        testSql!,
      ),
    ).rejects.toThrow();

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

  test("serializes concurrent replacements for a new source without mixing chunks", async () => {
    const writes = [
      {
        contentHash: "concurrent-a",
        chunks: [chunk("a-0", 0), chunk("a-1", 1)],
      },
      {
        contentHash: "concurrent-b",
        chunks: [chunk("b-0", 0), chunk("b-1", 1), chunk("b-2", 2)],
      },
    ];

    await Promise.all(
      writes.map((write) => replaceDocument({ ...base, ...write }, testSql!)),
    );

    const documents = await testSql!<{ content_hash: string }[]>`
      SELECT content_hash FROM rag.documents
      WHERE source_type = ${base.sourceType} AND source_ref = ${sourceRef}
    `;
    const chunks = await testSql!<{ content: string }[]>`
      SELECT content FROM rag.chunks
      WHERE source_type = ${base.sourceType} AND source_ref = ${sourceRef}
      ORDER BY chunk_index
    `;
    const winningWrite = writes.find((write) => write.contentHash === documents[0]?.content_hash);

    expect(winningWrite).toBeDefined();
    expect(chunks.map(({ content }) => content)).toEqual(
      winningWrite!.chunks.map(({ content }) => content),
    );
  });
});
