import { env } from '../config/env';
import { AppError } from '../lib/errors';
import type { RagQueryInput } from '../validation/rag';

export interface RagSource {
  source: string;
  file: string;
  snippet: string;
}

export interface RagQueryResult {
  answer: string;
  detected_language: string;
  normalized_query: string;
  sources: RagSource[];
  grounded: boolean;
}

export interface RagHealthResult {
  status: string;
  index_loaded: boolean;
  working_dir?: string;
  embedding_model?: string;
  embedding_dim?: number | null;
  llm_model?: string;
  document_count: number;
  chunk_count: number;
  entity_count: number;
  relation_count: number;
}

function baseUrl(): string {
  return env.RAG_SERVICE_URL.replace(/\/+$/, '');
}

async function readErrorDetail(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { detail?: unknown; message?: unknown };
    if (typeof payload.detail === 'string') return payload.detail;
    if (typeof payload.message === 'string') return payload.message;
  } catch {
    // Ignore non-JSON error bodies
  }
  return `RAG service returned HTTP ${response.status}`;
}

/// The timeout signal also covers reading the body. A service that sends 200
/// headers and then stalls rejects in json(), outside the fetch try/catch, so
/// that rejection has to be mapped here too.
async function readSuccessBody<T>(response: Response): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new AppError(504, 'rag_timeout', 'RAG response timed out');
    }
    throw new AppError(502, 'rag_error', 'RAG service returned an unreadable response');
  }
}

function unavailableHealth(): RagHealthResult {
  return {
    status: 'unavailable',
    index_loaded: false,
    document_count: 0,
    chunk_count: 0,
    entity_count: 0,
    relation_count: 0,
  };
}

export async function queryRagService(input: RagQueryInput): Promise<RagQueryResult> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl()}/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(env.RAG_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new AppError(504, 'rag_timeout', 'RAG query timed out');
    }
    throw new AppError(503, 'rag_unavailable', 'RAG service is unavailable');
  }

  if (!response.ok) {
    const detail = await readErrorDetail(response);
    if (response.status === 400 || response.status === 422) {
      throw new AppError(400, 'validation_error', detail);
    }
    if (response.status === 503) {
      throw new AppError(503, 'rag_unavailable', detail);
    }
    if (response.status === 504) {
      throw new AppError(504, 'rag_timeout', detail);
    }
    throw new AppError(502, 'rag_error', detail);
  }

  return readSuccessBody<RagQueryResult>(response);
}

export async function getRagHealth(): Promise<RagHealthResult> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl()}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    return unavailableHealth();
  }

  if (!response.ok) {
    return {
      status: 'error',
      index_loaded: false,
      document_count: 0,
      chunk_count: 0,
      entity_count: 0,
      relation_count: 0,
    };
  }

  // A body-read timeout must not be reported as a healthy index either.
  try {
    return await readSuccessBody<RagHealthResult>(response);
  } catch {
    return unavailableHealth();
  }
}
