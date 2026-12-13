import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as admin from "./admin-client";
import * as embedding from "./embedding";
import { ingest } from "./ingest-service";
import * as repository from "./repository";

const revision = "2026-12-13T00:00:00.000Z";

afterEach(() => mock.restore());

function setup() {
  spyOn(repository, "createIngestionRun").mockResolvedValue({
    id: "run", status: "pending", attemptToken: "attempt", created: true, operationMatches: true,
  });
  spyOn(repository, "replaceDocument").mockResolvedValue(null);
  spyOn(embedding, "embedTexts").mockResolvedValue([[1]]);
  return spyOn(repository, "updateIngestionRun").mockResolvedValue(true);
}

test("partial bulk ingestion returns a retryable error without overwriting item diagnostics", async () => {
  const update = setup();
  spyOn(admin, "getContentExport").mockResolvedValue({
    aboutMe: { bio: "Bio", experience: [], skills: [], sourceRevision: revision },
    blogs: [{
      id: "failed-blog", title: "Blog", url: "/blog", description: null, category: null,
      tags: [], publishedAt: revision, sourceRevision: revision, visible: true,
    }],
    projects: [], knowledgeDocs: [],
  });
  spyOn(embedding, "embedTexts").mockResolvedValueOnce([[1]]).mockRejectedValueOnce(new Error("offline"));

  await expect(ingest({ type: "all", idempotencyKey: "bulk" })).rejects.toMatchObject({
    code: "INGEST_PARTIAL", statusCode: 502,
  });
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0]?.[2]).toMatchObject({
    status: "partial", errorMessage: expect.stringContaining("blog:failed-blog:"),
  });
});

test.each([
  [revision, "2026-12-13 07:00:00.001+07"],
  ["2026-12-13T07:00:00.000+07", "2026-12-13T00:00:00.001Z"],
  ["2026-12-12 17:00:00-0700", "2026-12-13T07:00:00.001+07"],
])("an old event %s never writes or confirms newer Admin content %s", async (event, updatedAt) => {
  setup();
  spyOn(admin, "getKnowledgeDocById").mockResolvedValue({
    id: "doc", filename: "doc.txt", content: "new", indexed: false,
    updatedAt,
  });
  const confirm = spyOn(admin, "markKnowledgeDocIndexed").mockResolvedValue(true);
  const result = await ingest({ type: "knowledge", documentId: "doc", sourceRevision: event });
  expect(result.chunksIngested).toBe(0);
  expect(repository.replaceDocument).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
});

test.each([
  ["2026-12-12T23:59:59.999Z", "KNOWLEDGE_REVISION_PENDING"],
  ["invalid", "INVALID_KNOWLEDGE_REVISION"],
])("a mismatched Admin revision %s fails before writing", async (updatedAt, code) => {
  setup();
  spyOn(admin, "getKnowledgeDocById").mockResolvedValue({
    id: "doc", filename: "doc.txt", content: "old", indexed: false, updatedAt,
  });
  await expect(ingest({ type: "knowledge", documentId: "doc", sourceRevision: revision }))
    .rejects.toMatchObject({ code, statusCode: 502 });
  expect(repository.replaceDocument).not.toHaveBeenCalled();
});

test("a skipped knowledge write checks the content hash before retrying acknowledgement", async () => {
  setup();
  const doc = { id: "doc", filename: "doc.txt", content: "text", indexed: false, updatedAt: revision };
  spyOn(admin, "getKnowledgeDocById").mockResolvedValue(doc);
  const confirm = spyOn(admin, "markKnowledgeDocIndexed").mockResolvedValue(true);
  const ready = spyOn(repository, "hasReadyDocument").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const input = { type: "knowledge", documentId: doc.id, sourceRevision: revision } as const;

  await ingest(input);
  expect(confirm).not.toHaveBeenCalled();
  await ingest(input);
  const hash = new Bun.CryptoHasher("sha256").update(doc.content).digest("hex");
  expect(ready).toHaveBeenCalledTimes(2);
  expect(ready).toHaveBeenNthCalledWith(1, "knowledge", doc.id, revision, hash);
  expect(ready).toHaveBeenNthCalledWith(2, "knowledge", doc.id, revision, hash);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledWith(doc.id, revision);
});

test("a reused key for another operation never reaches document deletion", async () => {
  setup();
  spyOn(repository, "createIngestionRun").mockResolvedValue({
    id: "run", status: "completed", created: false, attemptToken: null, operationMatches: false,
  });
  const remove = spyOn(repository, "removeDocument").mockResolvedValue();
  await expect(ingest({
    type: "delete", sourceType: "knowledge", documentId: "doc", sourceRevision: revision, idempotencyKey: "k",
  })).rejects.toMatchObject({ code: "INGEST_IDEMPOTENCY_CONFLICT", statusCode: 409 });
  expect(remove).not.toHaveBeenCalled();
});

test.each([null, "invalid", undefined])("an export with revision %j fails before any write", async (value) => {
  const update = setup();
  spyOn(admin, "getContentExport").mockResolvedValue({
    aboutMe: { bio: "Bio", experience: [], skills: [], sourceRevision: revision },
    projects: [], blogs: [],
    knowledgeDocs: [{
      id: "doc", content: "text", filename: "doc.txt", indexed: false, sourceRevision: value as string,
    }],
  });
  await expect(ingest({ type: "all" })).rejects.toMatchObject({ code: "INVALID_SOURCE_REVISION" });
  expect(update.mock.calls[0]?.[2].status).toBe("failed");
  expect(embedding.embedTexts).not.toHaveBeenCalled();
});

test("single knowledge uses the same explicit sourceRevision as bulk", async () => {
  setup();
  spyOn(admin, "getKnowledgeDocById").mockResolvedValue({
    id: "doc", filename: "doc.txt", content: "text", indexed: false,
    updatedAt: "2026-12-12T01:00:00Z", sourceRevision: revision,
  });
  spyOn(repository, "hasReadyDocument").mockResolvedValue(false);
  await ingest({ type: "knowledge", documentId: "doc" });
  expect(repository.replaceDocument).toHaveBeenCalledWith(expect.objectContaining({ sourceRevision: revision }));
});

test("lease loss during embedding stops a bulk run before writes, acknowledgements and later items", async () => {
  setup();
  let heartbeat!: () => Promise<void>;
  spyOn(globalThis, "setInterval").mockImplementation(((fn: () => Promise<void>) => {
    heartbeat = fn;
    return { unref() {} };
  }) as unknown as typeof setInterval);
  spyOn(repository, "refreshIngestionRunLease").mockResolvedValue(false);
  spyOn(admin, "getContentExport").mockResolvedValue({
    aboutMe: { bio: "Bio", experience: [], skills: [], sourceRevision: revision },
    projects: [], blogs: [],
    knowledgeDocs: [{ id: "doc", content: "text", filename: "doc.txt", indexed: false, sourceRevision: revision }],
  });
  spyOn(embedding, "embedTexts").mockImplementation(async () => {
    await heartbeat();
    return [[1]];
  });
  const confirm = spyOn(admin, "markKnowledgeDocIndexed").mockResolvedValue(true);
  await expect(ingest({ type: "all" })).rejects.toMatchObject({ code: "INGEST_ATTEMPT_SUPERSEDED" });
  expect(embedding.embedTexts).toHaveBeenCalledTimes(1);
  expect(repository.replaceDocument).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
});
