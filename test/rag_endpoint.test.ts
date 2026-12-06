import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import { env } from '../src/config/env';

/// The request deadline covers reading the body too: a service can send 200
/// headers and then stall. Keep these two failures distinct — a timeout is a
/// 504, an unreadable body is a 502, neither is a successful answer.
function responseWithBodyFailure(kind: 'timeout' | 'invalid'): Response {
  const response = new Response('', {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  Object.defineProperty(response, 'json', {
    value: () =>
      Promise.reject(
        kind === 'timeout'
          ? Object.assign(new Error('body timed out'), { name: 'TimeoutError' })
          : new SyntaxError('unexpected end of JSON input'),
      ),
  });
  return response;
}

describe('RAG API endpoints (/api/rag)', () => {
  const originalFetch = globalThis.fetch;
  const originalRagApiKey = env.RAG_API_KEY;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    env.RAG_API_KEY = originalRagApiKey;
    vi.restoreAllMocks();
  });

  it('GET /api/rag/health returns 503 when Python RAG service is unreachable', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) as typeof fetch;

    const res = await request(app).get('/api/rag/health');
    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.status).toBe('unavailable');
    expect(res.body.index_loaded).toBe(false);
  });

  it('GET /api/rag/health returns 200 with index stats when Python RAG service is healthy', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'ok',
          index_loaded: true,
          document_count: 60,
          chunk_count: 60,
          entity_count: 120,
          relation_count: 90,
          embedding_model: 'BAAI/bge-m3',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as typeof fetch;

    const res = await request(app).get('/api/rag/health');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.index_loaded).toBe(true);
    expect(res.body.document_count).toBe(60);
  });

  it('POST /api/rag/query rejects unauthenticated callers with 401', async () => {
    const res = await request(app).post('/api/rag/query').send({ question: 'ধানের রোগ কী?' });
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('POST /api/rag/query validates empty question with 400 when x-rag-api-key matches', async () => {
    env.RAG_API_KEY = 'test-chatbot-rag-key-12345';

    const res = await request(app)
      .post('/api/rag/query')
      .set('x-rag-api-key', 'test-chatbot-rag-key-12345')
      .send({ question: '   ' });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('validation_error');
  });

  it('POST /api/rag/query proxies valid request with x-rag-api-key and returns answer + sources', async () => {
    env.RAG_API_KEY = 'test-chatbot-rag-key-12345';
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          answer: 'বেগুনের ব্যাকটেরিয়াজনিত ঢলে পড়া রোগের জন্য স্ট্রেপ্টোসাইক্লিন ব্যবহার করুন।',
          detected_language: 'bn',
          normalized_query: 'বেগুনের ব্যাকটেরিয়াজনিত ঢলে পড়া রোগের প্রতিকার কী?',
          sources: [
            {
              source: 'agriculture_kb',
              file: 'agriculture_kb/agrisense_knowledge_chunks.jsonl#CHUNK_BRI_BW_000',
              snippet: 'ফসল: বেগুন (Brinjal)। রোগ: ব্যাকটেরিয়াজনিত ঢলে পড়া...',
            },
          ],
          grounded: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as typeof fetch;

    const res = await request(app)
      .post('/api/rag/query')
      .set('x-rag-api-key', 'test-chatbot-rag-key-12345')
      .send({
        question: 'বেগুনের ব্যাকটেরিয়াজনিত ঢলে পড়া রোগের প্রতিকার কী?',
        conversation_history: [{ role: 'user', content: 'হ্যালো' }],
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.detected_language).toBe('bn');
    expect(res.body.grounded).toBe(true);
    expect(Array.isArray(res.body.sources)).toBe(true);
    expect(res.body.sources[0].source).toBe('agriculture_kb');
  });

  it('maps a stalled response body to rag_timeout, not a generic failure', async () => {
    env.RAG_API_KEY = 'test-chatbot-rag-key-12345';
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(responseWithBodyFailure('timeout')) as typeof fetch;

    const res = await request(app)
      .post('/api/rag/query')
      .set('x-rag-api-key', 'test-chatbot-rag-key-12345')
      .send({ question: 'ধানের রোগ কী?' });

    expect(res.status).toBe(504);
    expect(res.body.code).toBe('rag_timeout');
  });

  it('maps an unreadable response body to a documented 502', async () => {
    env.RAG_API_KEY = 'test-chatbot-rag-key-12345';
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(responseWithBodyFailure('invalid')) as typeof fetch;

    const res = await request(app)
      .post('/api/rag/query')
      .set('x-rag-api-key', 'test-chatbot-rag-key-12345')
      .send({ question: 'ধানের রোগ কী?' });

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('rag_error');
  });

  it('reports health as unavailable when its body read stalls', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(responseWithBodyFailure('timeout')) as typeof fetch;

    const res = await request(app).get('/api/rag/health');

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('unavailable');
    expect(res.body.index_loaded).toBe(false);
  });
});
