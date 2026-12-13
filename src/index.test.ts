import { describe, expect, test } from 'bun:test';
import { config } from './config';

Object.defineProperty(config, 'ragIngestServiceToken', { value: 'test-ingest-token' });
const { default: server } = await import('./index');

describe('ingest revision validation', () => {
  test.each(['infinity', '-infinity', '1700000000000', 123, null, {}, false])('rejects invalid %j before ingestion', async (sourceRevision) => {
    const response = await server.fetch(new Request('http://localhost/ingest', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Token': 'test-ingest-token',
      },
      body: JSON.stringify({
        type: 'project',
        documentId: 'revision-validation-test',
        sourceRevision,
      }),
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      success: false,
      error: { code: 'INVALID_INGEST_REQUEST' },
    });
  });
});
