import { isTimestampRevision } from "@naufalrf/contracts";
import * as adminClient from "./admin-client";
import { config } from "./config";
import { embedTexts } from "./embedding";
import { RagServiceError } from "./errors";
import { buildSourceMetadata } from "./prompt-builder";
import * as repository from "./repository";
import type {
  ChunkWritePayload,
  ContentExport,
  IngestRequest,
  IngestResponse,
} from "./types";

function chunkText(
  text: string,
  targetTokens: number,
  overlapTokens: number,
): Array<{ content: string; chunkIndex: number; tokenCount: number }> {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const paragraphs = normalized
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return [];

  const estimateTokens = (s: string): number => Math.ceil(s.length / 4);

  const rawChunks: string[] = [];
  let currentParts: string[] = [];

  for (const paragraph of paragraphs) {
    const candidate =
      currentParts.length > 0
        ? currentParts.concat(paragraph).join("\n\n")
        : paragraph;
    if (estimateTokens(candidate) <= targetTokens) {
      currentParts.push(paragraph);
      continue;
    }

    if (currentParts.length > 0) {
      rawChunks.push(currentParts.join("\n\n"));
      currentParts = [];
    }

    if (estimateTokens(paragraph) <= targetTokens) {
      currentParts = [paragraph];
      continue;
    }

    for (let pos = 0; pos < paragraph.length; ) {
      const slice = paragraph.slice(pos, pos + targetTokens * 4);
      rawChunks.push(slice.trim());
      const step = Math.max(targetTokens * 4 - overlapTokens * 4, targetTokens);
      pos += step;
    }
  }

  if (currentParts.length > 0) {
    rawChunks.push(currentParts.join("\n\n"));
  }

  const chunks: Array<{
    content: string;
    chunkIndex: number;
    tokenCount: number;
  }> = [];
  let previousTail = "";

  for (let idx = 0; idx < rawChunks.length; idx++) {
    const raw = rawChunks[idx]!;
    const content = previousTail
      ? `${previousTail}\n\n${raw}`.trim()
      : raw;
    const tokenCount = estimateTokens(content);
    chunks.push({ content, chunkIndex: idx, tokenCount });

    const tailStart = Math.max(0, raw.length - overlapTokens * 4);
    previousTail = raw.slice(tailStart).trim();
  }

  return chunks;
}

type Attempt = { id: string; signal: AbortSignal; revision: string | undefined };

async function ingestTextDocument(attempt: Attempt, params: {
  sourceType: string;
  sourceRef: string;
  title: string;
  text: string;
  visibility: string;
  sensitivity: string;
  mimeType: string;
  storageKey: string | null;
  tags: string[];
  extraMetadata: Record<string, unknown>;
  sourceRevision: string;
}): Promise<{ chunksWritten: number; source: string; contentHash: string | null }> {
  const {
    sourceType,
    sourceRef,
    title,
    text,
    visibility,
    sensitivity,
    mimeType,
    storageKey,
    tags,
    extraMetadata,
    sourceRevision,
  } = params;

  attempt.signal.throwIfAborted();
  const contentTime = revisionMillis(sourceRevision, sourceType);
  if (attempt.revision !== undefined) {
    const eventTime = revisionMillis(attempt.revision);
    if (eventTime < contentTime) {
      return { chunksWritten: 0, source: `${sourceType}:${sourceRef}`, contentHash: null };
    }
    if (eventTime > contentTime) {
      throw new RagServiceError(
        "Source revision is not available yet.",
        sourceType === "knowledge" ? "KNOWLEDGE_REVISION_PENDING" : "SOURCE_REVISION_PENDING",
        502,
      );
    }
  }
  if (!text.trim()) {
    throw new RagServiceError(
      `No content available for ${sourceType}:${sourceRef}.`,
      "INGEST_NO_CONTENT",
      400,
    );
  }

  const source = `${sourceType}:${sourceRef}${title ? ` (${title})` : ""}`;
  const rawChunks = chunkText(
    text,
    config.chunkTargetTokens,
    config.chunkOverlapTokens,
  );

  const contents = rawChunks.map((c) => c.content);
  const embeddings = await embedTexts(contents);

  const contentHash = await crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(text))
    .then((hash) =>
      Array.from(new Uint8Array(hash))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join(""),
    );
  const excerpt = text.slice(0, 500).trim();

  const chunkRows: ChunkWritePayload[] = [];
  for (let i = 0; i < rawChunks.length; i++) {
    const rawChunk = rawChunks[i]!;
    const embedding = embeddings[i]!;
    const checksum = await crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(rawChunk.content))
      .then((hash) =>
        Array.from(new Uint8Array(hash))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join(""),
      );
    chunkRows.push({
      chunkIndex: rawChunk.chunkIndex,
      content: rawChunk.content,
      tokenCount: rawChunk.tokenCount,
      checksum,
      embedding,
      metadata: {
        ...buildSourceMetadata(sourceType, sourceRef, title),
        ...extraMetadata,
      },
      visibility,
      sourceType,
      sourceRef,
    });
  }

  attempt.signal.throwIfAborted();
  const saved = await repository.replaceDocument({
    sourceType,
    sourceRef,
    title,
    visibility,
    sensitivity,
    storageKey,
    mimeType,
    tags,
    metadata: {
      ...buildSourceMetadata(sourceType, sourceRef, title),
      ...extraMetadata,
    },
    contentHash,
    contentExcerpt: excerpt,
    sourceRevision,
    chunks: chunkRows,
  });

  return { chunksWritten: saved ? chunkRows.length : 0, source, contentHash };
}

function revisionMillis(value: string, sourceType?: string): number {
  // PostgreSQL accepts a space separator and +07 or +0700. Parse one ISO shape on Bun.
  const millis = typeof value === "string" && isTimestampRevision(value)
    ? Date.parse(value.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00").replace(/([+-]\d{2})(\d{2})$/, "$1:$2"))
    : NaN;
  if (!Number.isFinite(millis)) {
    throw new RagServiceError(
      "Invalid source revision from Admin.",
      sourceType === "knowledge" ? "INVALID_KNOWLEDGE_REVISION" : "INVALID_SOURCE_REVISION",
      502,
    );
  }
  return millis;
}

async function ingestKnowledgeDoc(
  doc: ContentExport["knowledgeDocs"][number],
  attempt: Attempt,
): Promise<{ chunksWritten: number; source: string }> {
  const revision = doc.sourceRevision;
  const result = await ingestTextDocument(attempt, {
    sourceType: "knowledge",
    sourceRef: doc.id,
    title: doc.filename,
    text: doc.content,
    visibility: "public",
    sensitivity: "normal",
    mimeType: "text/plain",
    storageKey: null,
    tags: ["knowledge"],
    extraMetadata: { origin: "knowledge-doc", run_id: attempt.id },
    sourceRevision: revision,
  });
  // A previous write can commit before its Admin acknowledgement is lost.
  // A stale revision, changed payload or tombstone must never be acknowledged.
  attempt.signal.throwIfAborted();
  if (result.contentHash && (result.chunksWritten > 0 ||
    await repository.hasReadyDocument("knowledge", doc.id, revision, result.contentHash))) {
    attempt.signal.throwIfAborted();
    await adminClient.markKnowledgeDocIndexed(doc.id, revision);
  }
  return result;
}

async function ingestProject(
  project: ContentExport["projects"][number],
  attempt: Attempt,
): Promise<{ chunksWritten: number; source: string }> {
  const sections: string[] = [
    `# ${project.title}`,
    project.summary ? `## Summary\n${project.summary.trim()}` : "",
    project.description
      ? `## Description\n${project.description.trim()}`
      : "",
    project.techStack.length > 0
      ? `## Technologies\n${project.techStack.join(", ")}`
      : "",
    project.content.trim().startsWith("#")
      ? project.content.trim()
      : `## Project Details\n${project.content.trim()}`,
  ];

  if (!project.content.trim()) {
    for (const ctx of project.contexts ?? []) {
      sections.push(`## ${ctx.title}\n${ctx.content.trim()}`);
    }
  }

  return ingestTextDocument(attempt, {
    sourceType: "project",
    sourceRef: project.slug,
    title: project.title,
    text: sections.filter(Boolean).join("\n\n"),
    visibility: "public",
    sensitivity: "normal",
    mimeType: "text/markdown",
    storageKey: null,
    tags: ["project"],
    extraMetadata: { origin: "project-export", run_id: attempt.id },
    sourceRevision: project.sourceRevision,
  });
}

async function ingestAbout(
  export_: ContentExport,
  attempt: Attempt,
): Promise<{ chunksWritten: number; source: string }> {
  const about = export_.aboutMe;
  const experienceLines = about.experience.map((item) => {
    const period = `${item.startDate} - ${item.endDate ?? "Present"}`;
    const location = item.location ? ` (${item.location})` : "";
    const summary = `${item.type}: ${item.title} at ${item.organization} - ${period}${location}`;
    return item.description ? `${summary}. ${item.description.trim()}` : summary;
  });
  const skillNames = about.skills.map((s) =>
    typeof s === "string" ? s.trim() : s.name.trim(),
  );

  const sections: string[] = [
    "# About NaufalRF",
    about.bio ? `## Bio\n${about.bio.trim()}` : "",
    skillNames.length > 0 ? `## Skills\n${skillNames.join(", ")}` : "",
    experienceLines.length > 0
      ? `## Experience\n${experienceLines.map((l) => `- ${l}`).join("\n")}`
      : "",
  ];

  return ingestTextDocument(attempt, {
    sourceType: "about",
    sourceRef: "naufal",
    title: "About NaufalRF",
    text: sections.filter(Boolean).join("\n\n"),
    visibility: "public",
    sensitivity: "normal",
    mimeType: "text/markdown",
    storageKey: null,
    tags: ["about"],
    extraMetadata: { origin: "about-export", run_id: attempt.id },
    sourceRevision: about.sourceRevision,
  });
}

async function ingestBlog(
  blog: ContentExport["blogs"][number],
  attempt: Attempt,
): Promise<{ chunksWritten: number; source: string }> {
  const sections: string[] = [
    `# ${blog.title}`,
    blog.category ? `Category: ${blog.category}` : "",
    blog.tags.length > 0 ? `Tags: ${blog.tags.join(", ")}` : "",
    blog.description ? `## Description
${blog.description.trim()}` : "",
    `Published: ${blog.publishedAt}`,
    `Read more: ${blog.url}`,
  ];

  return ingestTextDocument(attempt, {
    sourceType: "blog",
    sourceRef: blog.id,
    title: blog.title,
    text: sections.filter(Boolean).join("\n\n"),
    visibility: "public",
    sensitivity: "normal",
    mimeType: "text/markdown",
    storageKey: null,
    tags: ["blog"],
    extraMetadata: {
      origin: "blog-export",
      run_id: attempt.id,
      url: blog.url,
      route: blog.url,
      route_label: `Read: ${blog.title}`,
    },
    sourceRevision: blog.sourceRevision,
  });
}

export async function ingest(request: IngestRequest): Promise<IngestResponse> {
  const run = await repository.createIngestionRun(
    request.type,
    request as unknown as Record<string, unknown>,
    request.idempotencyKey,
  );
  if (!run.created) {
    if (!run.operationMatches) {
      throw new RagServiceError(
        'This idempotency key is already bound to a different ingestion request.',
        'INGEST_IDEMPOTENCY_CONFLICT',
        409,
      );
    }
    if (run.status === 'completed') {
      return { success: true, chunksIngested: 0, source: request.documentId ?? request.type };
    }
    throw new RagServiceError('An ingestion with this idempotency key is already claimed.', 'INGEST_IN_PROGRESS', 409);
  }
  const runId = run.id;
  const attemptToken = run.attemptToken;
  if (!attemptToken) throw new Error('Created ingestion run has no attempt token');
  const controller = new AbortController();
  const updateRun = async (updates: Parameters<typeof repository.updateIngestionRun>[2]) => {
    controller.signal.throwIfAborted();
    const updated = await repository.updateIngestionRun(runId, attemptToken, updates);
    if (!updated && updates.status !== 'failed') {
      throw new RagServiceError('This ingestion attempt was superseded by a retry.', 'INGEST_ATTEMPT_SUPERSEDED', 409);
    }
  };
  const attempt = {
    id: runId,
    signal: controller.signal,
    revision: request.type === "all" ? undefined : request.sourceRevision,
  };
  const leaseHeartbeat = setInterval(async () => {
    try {
      if (!await repository.refreshIngestionRunLease(runId, attemptToken)) {
        controller.abort(new RagServiceError("Ingestion lease was lost.", "INGEST_ATTEMPT_SUPERSEDED", 409));
      }
    } catch {
      controller.abort(new RagServiceError("Cannot renew ingestion lease.", "INGEST_LEASE_UNAVAILABLE", 503));
    }
  }, 60_000);
  leaseHeartbeat.unref?.();

  try {
    if (request.type === "delete") {
      if (!request.documentId || !request.sourceType || !request.sourceRevision) {
        throw new RagServiceError(
          "documentId, sourceType, and sourceRevision are required for deletion.",
          "INGEST_REQUEST_INVALID",
          400,
        );
      }
      await repository.removeDocument({
        sourceType: request.sourceType,
        sourceRef: request.documentId,
        sourceRevision: request.sourceRevision,
      });
      await updateRun({ status: "completed", chunksWritten: 0 });
      return { success: true, chunksIngested: 0, source: `${request.sourceType}:${request.documentId}` };
    }

    if (request.type === "knowledge") {
      if (!request.documentId) {
        throw new RagServiceError(
          "documentId is required for knowledge ingestion.",
          "INGEST_REQUEST_INVALID",
          400,
        );
      }
      const doc = await adminClient.getKnowledgeDocById(request.documentId);
      // Older Admin images return only updatedAt for this endpoint.
      const sourceRevision = doc.sourceRevision === undefined ? doc.updatedAt : doc.sourceRevision;
      const result = await ingestKnowledgeDoc({ ...doc, sourceRevision }, attempt);
      await updateRun({
        status: "completed",
        chunksWritten: result.chunksWritten,
      });
      return { success: true, chunksIngested: result.chunksWritten, source: result.source };
    }

    if (request.type === "project") {
      if (!request.documentId) {
        throw new RagServiceError(
          "documentId is required for project ingestion.",
          "INGEST_REQUEST_INVALID",
          400,
        );
      }
      const export_ = await adminClient.getContentExport();
      const project = export_.projects.find((p) => p.slug === request.documentId);
      if (!project) {
        throw new RagServiceError(
          `Project not found for slug ${request.documentId}.`,
          "INGEST_REQUEST_INVALID",
          400,
        );
      }
      const result = await ingestProject(project, attempt);
      await updateRun({
        status: "completed",
        chunksWritten: result.chunksWritten,
      });
      return { success: true, chunksIngested: result.chunksWritten, source: result.source };
    }

    if (request.type === "about") {
      const export_ = await adminClient.getContentExport();
      const result = await ingestAbout(export_, attempt);
      await updateRun({
        status: "completed",
        chunksWritten: result.chunksWritten,
      });
      return { success: true, chunksIngested: result.chunksWritten, source: result.source };
    }

    if (request.type === "blog") {
      if (!request.documentId) {
        throw new RagServiceError(
          "documentId is required for blog ingestion.",
          "INGEST_REQUEST_INVALID",
          400,
        );
      }
      const export_ = await adminClient.getContentExport();
      const blog = export_.blogs.find((b) => b.id === request.documentId);
      if (!blog) {
        throw new RagServiceError(
          `Blog link not found for id ${request.documentId}.`,
          "INGEST_REQUEST_INVALID",
          400,
        );
      }
      const result = await ingestBlog(blog, attempt);
      await updateRun({
        status: "completed",
        chunksWritten: result.chunksWritten,
      });
      return { success: true, chunksIngested: result.chunksWritten, source: result.source };
    }

    let totalChunks = 0;
    const export_ = await adminClient.getContentExport();
    // Reject incomplete snapshots before writing any part of a bulk export.
    for (const item of [export_.aboutMe, ...export_.projects, ...export_.knowledgeDocs, ...export_.blogs]) {
      revisionMillis(item.sourceRevision);
    }
    const errors: string[] = [];

    try {
      const aboutResult = await ingestAbout(export_, attempt);
      totalChunks += aboutResult.chunksWritten;
    } catch (err) {
      attempt.signal.throwIfAborted();
      errors.push(`about:${err}`);
    }

    for (const project of export_.projects) {
      try {
        const projectResult = await ingestProject(project, attempt);
        totalChunks += projectResult.chunksWritten;
      } catch (err) {
        attempt.signal.throwIfAborted();
        errors.push(`project:${project.slug}:${err}`);
      }
    }

    for (const doc of export_.knowledgeDocs) {
      try {
        const knowledgeResult = await ingestKnowledgeDoc(doc, attempt);
        totalChunks += knowledgeResult.chunksWritten;
      } catch (err) {
        attempt.signal.throwIfAborted();
        errors.push(`knowledge:${doc.id}:${err}`);
      }
    }

    for (const blog of export_.blogs) {
      try {
        const blogResult = await ingestBlog(blog, attempt);
        totalChunks += blogResult.chunksWritten;
      } catch (err) {
        attempt.signal.throwIfAborted();
        errors.push(`blog:${blog.id}:${err}`);
      }
    }

    const status = errors.length > 0 ? "partial" : "completed";
    await updateRun({
      status,
      chunksWritten: totalChunks,
      errorMessage: errors.length > 0 ? errors.join("; ") : null,
    });
    if (status === "completed") {
      return { success: true, chunksIngested: totalChunks, source: "all" };
    }
  } catch (err) {
    await repository.updateIngestionRun(runId, attemptToken, {
      status: "failed",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    throw err;
  } finally {
    clearInterval(leaseHeartbeat);
  }

  // Keep the partial run and item diagnostics intact for a same-key retry.
  throw new RagServiceError("Some documents could not be indexed. Retry the ingestion.", "INGEST_PARTIAL", 502);
}
