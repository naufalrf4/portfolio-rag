import { isTimestampRevision } from "@naufalrf/contracts";
import { sql } from "./db";
import type { Sql } from "./db";
import type { ChunkWritePayload, RetrievedChunk } from "./types";

function formatEmbedding(values: number[]): string {
  return `[${values.join(",")}]`;
}

function asJsonValue(value: Record<string, unknown>): Record<string, string | number | boolean | null> {
  return value as Record<string, string | number | boolean | null>;
}

function asMetadataObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
    }
  }
  return {};
}

export function mergeRetrievedChunks(
  denseResults: RetrievedChunk[],
  lexicalResults: RetrievedChunk[],
  limit: number,
): RetrievedChunk[] {
  const merged = new Map<string, RetrievedChunk>();
  const maxLexicalScore = lexicalResults.reduce(
    (max, c) => Math.max(max, c.lexicalScore),
    0,
  );

  for (const chunk of denseResults) {
    const key = `${chunk.source}::${chunk.content}`;
    merged.set(key, {
      source: chunk.source,
      content: chunk.content,
      score: chunk.denseScore,
      metadata: { ...chunk.metadata },
      denseScore: chunk.denseScore,
      lexicalScore: 0,
      matchReasons: ["dense"],
    });
  }

  for (const chunk of lexicalResults) {
    const key = `${chunk.source}::${chunk.content}`;
    const normalizedLexical = maxLexicalScore > 0 ? chunk.lexicalScore / maxLexicalScore : 0;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, {
        source: chunk.source,
        content: chunk.content,
        score: normalizedLexical,
        metadata: { ...chunk.metadata },
        denseScore: 0,
        lexicalScore: normalizedLexical,
        matchReasons: ["lexical"],
      });
      continue;
    }
    existing.lexicalScore = Math.max(existing.lexicalScore, normalizedLexical);
    if (!existing.matchReasons.includes("lexical")) {
      existing.matchReasons.push("lexical");
    }
  }

  for (const chunk of merged.values()) {
    chunk.score = Math.min(1, chunk.denseScore * 0.7 + chunk.lexicalScore * 0.3);
  }

  return [...merged.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

interface DocRow {
  id: string;
  source_type: string;
  source_ref: string;
  title: string;
  visibility: string;
  sensitivity: string;
  storage_key: string | null;
  mime_type: string | null;
  status: string;
  tags: string[];
  metadata: Record<string, unknown>;
  content_hash: string | null;
  content_excerpt: string | null;
  source_revision: string;
  last_ingested_at: string | null;
  created_at: string;
  updated_at: string;
}

function requireSourceRevision(value: string) {
  if (typeof value !== "string" || !isTimestampRevision(value)) {
    throw new Error("Document write requires a valid source revision");
  }
}

export async function replaceDocument(
  params: {
    sourceType: string;
    sourceRef: string;
    title: string;
    visibility: string;
    sensitivity: string;
    storageKey: string | null;
    mimeType: string | null;
    tags: string[];
    metadata: Record<string, unknown>;
    contentHash: string | null;
    contentExcerpt: string | null;
    sourceRevision: string;
    chunks: ChunkWritePayload[];
  },
  database: Sql = sql,
): Promise<DocRow | null> {
  requireSourceRevision(params.sourceRevision);
  for (const chunk of params.chunks) {
    if (chunk.embedding.length === 0) {
      throw new Error(
        `replaceDocument: chunk ${chunk.chunkIndex} for ${params.sourceType}:${params.sourceRef} has an empty embedding`,
      );
    }
  }

  return database.begin(async (tx) => {
    const rows = await tx<DocRow[]>`
      INSERT INTO rag.documents (
        source_type, source_ref, title, visibility, sensitivity,
        storage_key, mime_type, tags, metadata, content_hash, content_excerpt, source_revision, status
      ) VALUES (
        ${params.sourceType}, ${params.sourceRef}, ${params.title},
        ${params.visibility}, ${params.sensitivity},
        ${params.storageKey}, ${params.mimeType},
        ${database.json(params.tags)}, ${database.json(
          params.metadata as Record<string, string | number | boolean | null>,
        )},
        ${params.contentHash}, ${params.contentExcerpt},
        ${params.sourceRevision}::timestamptz, 'ready'
      )
      ON CONFLICT (source_type, source_ref) DO UPDATE SET
        title = EXCLUDED.title,
        visibility = EXCLUDED.visibility,
        sensitivity = EXCLUDED.sensitivity,
        storage_key = EXCLUDED.storage_key,
        mime_type = EXCLUDED.mime_type,
        tags = EXCLUDED.tags,
        metadata = EXCLUDED.metadata,
        content_hash = EXCLUDED.content_hash,
        content_excerpt = EXCLUDED.content_excerpt,
        source_revision = EXCLUDED.source_revision,
        updated_at = now()
      WHERE rag.documents.source_revision < EXCLUDED.source_revision
      RETURNING *
    `;
    const document = rows[0];
    if (!document) return null;
    await tx`DELETE FROM rag.chunks WHERE document_id = ${document.id}`;

    for (const chunk of params.chunks) {
      const embStr = formatEmbedding(chunk.embedding);
      const metadataValue = asJsonValue(chunk.metadata);
      await tx.unsafe(
        `INSERT INTO rag.chunks (
          id, document_id, chunk_index, source_type, source_ref,
          visibility, content, contextual_content, token_count, checksum, metadata, embedding, created_at
        ) VALUES (
          gen_random_uuid(), $1, $2,
          $3, $4, $5,
          $6, $7, $8,
          $9, $10::jsonb, $11::vector, now()
        )`,
        [
          document.id,
          chunk.chunkIndex,
          chunk.sourceType,
          chunk.sourceRef,
          chunk.visibility,
          chunk.content,
          chunk.content,
          chunk.tokenCount,
          chunk.checksum,
          metadataValue,
          embStr,
        ],
      );
    }

    await tx`
      UPDATE rag.documents SET status = 'ready', last_ingested_at = now()
      WHERE id = ${document.id}
    `;
    return document;
  });
}

export async function hasReadyDocument(
  sourceType: string,
  sourceRef: string,
  sourceRevision: string,
  contentHash: string,
  database: Sql = sql,
): Promise<boolean> {
  const rows = await database`
    SELECT 1 FROM rag.documents
    WHERE source_type = ${sourceType} AND source_ref = ${sourceRef}
      AND source_revision = ${sourceRevision}::timestamptz
      AND status = 'ready' AND content_hash = ${contentHash}
  `;
  return rows.length > 0;
}

export async function removeDocument(params: {
  sourceType: string;
  sourceRef: string;
  sourceRevision: string;
}, database: Sql = sql): Promise<void> {
  requireSourceRevision(params.sourceRevision);
  await database.begin(async (tx) => {
    const rows = await tx<{ id: string }[]>`
      INSERT INTO rag.documents (
        source_type, source_ref, title, visibility, sensitivity, tags, status, source_revision
      ) VALUES (
        ${params.sourceType}, ${params.sourceRef}, 'Deleted source', 'private',
        'normal', '[]'::jsonb, 'deleted', ${params.sourceRevision}::timestamptz
      )
      ON CONFLICT (source_type, source_ref) DO UPDATE SET
        title = 'Deleted source', visibility = 'private', sensitivity = 'normal',
        storage_key = NULL, mime_type = NULL, tags = EXCLUDED.tags, metadata = '{}',
        content_hash = NULL, content_excerpt = NULL,
        status = 'deleted', source_revision = EXCLUDED.source_revision, updated_at = now()
      WHERE rag.documents.source_revision < EXCLUDED.source_revision
      RETURNING id
    `;
    if (rows[0]) await tx`DELETE FROM rag.chunks WHERE document_id = ${rows[0].id}`;
  });
}

export async function createIngestionRun(
  triggerType: string,
  requestPayload: Record<string, unknown>,
  idempotencyKey?: string,
  database: Sql = sql,
): Promise<{ id: string; status: string; attemptToken: string | null; created: boolean; operationMatches: boolean }> {
  const attemptToken = crypto.randomUUID();
  if (!idempotencyKey) {
    const rows = await database<{ id: string; status: string; attempt_token: string }[]>`
      INSERT INTO rag.ingestion_runs (trigger_type, request_payload, attempt_token, status)
      VALUES (${triggerType}, ${database.json(requestPayload as never)}, ${attemptToken}, 'pending')
      RETURNING id, status, attempt_token
    `;
    return { id: rows[0]!.id, status: rows[0]!.status, attemptToken: rows[0]!.attempt_token, created: true, operationMatches: true };
  }

  const inserted = await database<{ id: string; status: string; attempt_token: string }[]>`
    INSERT INTO rag.ingestion_runs (trigger_type, request_payload, idempotency_key, attempt_token, status)
    VALUES (${triggerType}, ${database.json(requestPayload as never)}, ${idempotencyKey}, ${attemptToken}, 'pending')
    ON CONFLICT (idempotency_key) DO UPDATE SET
      trigger_type = EXCLUDED.trigger_type,
      request_payload = EXCLUDED.request_payload,
      attempt_token = EXCLUDED.attempt_token,
      status = 'pending',
      chunks_written = 0,
      error_message = NULL,
      started_at = now(),
      completed_at = NULL
    WHERE rag.ingestion_runs.trigger_type = EXCLUDED.trigger_type
      AND rag.ingestion_runs.request_payload = EXCLUDED.request_payload
      AND (
        rag.ingestion_runs.status IN ('failed', 'partial')
        OR (rag.ingestion_runs.status = 'pending' AND rag.ingestion_runs.started_at < now() - interval '3 minutes')
      )
    RETURNING id, status, attempt_token
  `;
  if (inserted[0]) {
    return {
      id: inserted[0].id,
      status: inserted[0].status,
      attemptToken: inserted[0].attempt_token,
      created: true,
      operationMatches: true,
    };
  }

  const existing = await database<{ id: string; status: string; operation_matches: boolean }[]>`
    SELECT id, status,
      trigger_type = ${triggerType} AND request_payload = ${database.json(requestPayload as never)} AS operation_matches
    FROM rag.ingestion_runs WHERE idempotency_key = ${idempotencyKey}
  `;
  if (!existing[0]) throw new Error('Idempotent ingestion run disappeared');
  return { ...existing[0], attemptToken: null, created: false, operationMatches: existing[0].operation_matches };
}

export async function updateIngestionRun(
  runId: string,
  attemptToken: string,
  updates: {
    status: string;
    documentId?: string | null;
    chunksWritten?: number | null;
    errorMessage?: string | null;
  },
  database: Sql = sql,
): Promise<boolean> {
  const setClauses: string[] = [];
  const vals: unknown[] = [];
  let idx = 1;

  setClauses.push(`status = $${idx++}`);
  vals.push(updates.status);

  if (updates.documentId !== undefined) {
    setClauses.push(`document_id = $${idx++}`);
    vals.push(updates.documentId);
  }
  if (updates.chunksWritten !== undefined) {
    setClauses.push(`chunks_written = $${idx++}`);
    vals.push(updates.chunksWritten);
  }
  if (updates.errorMessage !== undefined) {
    setClauses.push(`error_message = $${idx++}`);
    vals.push(updates.errorMessage);
  }

  if (["completed", "partial", "failed"].includes(updates.status)) {
    setClauses.push(`completed_at = now()`);
  }

  setClauses.push(`attempt_token = $${idx++}`);
  vals.push(attemptToken, runId, attemptToken);
  const rows = await database.unsafe<{ id: string }[]>(
    `UPDATE rag.ingestion_runs SET ${setClauses.join(", ")} WHERE id = $${idx} AND attempt_token = $${idx + 1} RETURNING id`,
    vals as never[],
  );
  return rows.length > 0;
}

export async function refreshIngestionRunLease(
  runId: string,
  attemptToken: string,
  database: Sql = sql,
): Promise<boolean> {
  const rows = await database<{ id: string }[]>`
    UPDATE rag.ingestion_runs SET started_at = now()
    WHERE id = ${runId} AND attempt_token = ${attemptToken} AND status = 'pending'
    RETURNING id
  `;
  return rows.length > 0;
}

export async function searchChunksHybrid(
  queryEmbedding: number[],
  queryText: string,
  limit: number,
  visibilities: string[],
): Promise<RetrievedChunk[]> {
  if (limit <= 0) {
    throw new Error(`searchChunksHybrid: limit must be a positive integer, got ${limit}`);
  }
  const candidateLimit = Math.max(limit * 3, limit);
  const denseResults = await searchChunksDense(queryEmbedding, candidateLimit, visibilities);
  const lexicalResults = await searchChunksLexical(queryText, candidateLimit, visibilities);
  return mergeRetrievedChunks(denseResults, lexicalResults, limit);
}

async function searchChunksDense(
  queryEmbedding: number[],
  limit: number,
  visibilities: string[],
): Promise<RetrievedChunk[]> {
  if (limit <= 0) {
    throw new Error(`searchChunksDense: limit must be a positive integer, got ${limit}`);
  }
  const embStr = formatEmbedding(queryEmbedding);
  const rows = await sql.unsafe(
    `
    SELECT
      c.source_type, c.source_ref, c.content, c.metadata,
      1 - (c.embedding <=> $1::vector) AS dense_score
    FROM rag.chunks c
    JOIN rag.documents d ON c.document_id = d.id
    WHERE c.visibility = ANY($2::text[]) AND d.status = 'ready'
    ORDER BY c.embedding <=> $1::vector
    LIMIT $3
  `,
    [embStr, visibilities, limit],
  );

  return rows.map((row: Record<string, unknown>) => {
    const metadata = asMetadataObject(row.metadata);
    const denseScore = Math.max(0, Number(row.dense_score) || 0);
    return {
      source: String(
        metadata.source_label ?? `${row.source_type}:${row.source_ref}`,
      ),
      content: String(row.content ?? ""),
      score: denseScore,
      metadata,
      denseScore,
      lexicalScore: 0,
      matchReasons: ["dense"],
    };
  });
}

async function searchChunksLexical(
  queryText: string,
  limit: number,
  visibilities: string[],
): Promise<RetrievedChunk[]> {
  const normalized = queryText.trim();
  if (!normalized) return [];

  const rows = await sql.unsafe(
    `
    SELECT
      c.source_type, c.source_ref, c.content, c.metadata,
      ts_rank_cd(
        to_tsvector('simple', coalesce(c.content, '')),
        websearch_to_tsquery('simple', $1)
      ) AS lexical_rank
    FROM rag.chunks c
    JOIN rag.documents d ON c.document_id = d.id
    WHERE
      c.visibility = ANY($2::text[])
      AND d.status = 'ready'
      AND to_tsvector('simple', coalesce(c.content, '')) @@ websearch_to_tsquery('simple', $1)
    ORDER BY lexical_rank DESC
    LIMIT $3
  `,
    [normalized, visibilities, limit],
  );

  return rows.map((row: Record<string, unknown>) => {
    const metadata = asMetadataObject(row.metadata);
    const lexicalScore = Math.max(0, Number(row.lexical_rank) || 0);
    return {
      source: String(
        metadata.source_label ?? `${row.source_type}:${row.source_ref}`,
      ),
      content: String(row.content ?? ""),
      score: lexicalScore,
      metadata,
      denseScore: 0,
      lexicalScore,
      matchReasons: ["lexical"],
    };
  });
}
