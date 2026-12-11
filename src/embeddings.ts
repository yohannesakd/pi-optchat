import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import type { Embedder, VectorCache } from './core/retrieval.ts';
import { atomicWrite } from './store.ts';

const GEMINI_EMBED_MODEL = 'gemini-embedding-001';
const GEMINI_EMBED_DIM = 256;
/** Per-request timeout for embedding calls so slow network never hangs search (falls back to local BM25). */
const EMBED_TIMEOUT_MS = 20_000;
const EMBED_RETRY_DELAYS_MS = [1000, 2000, 4000];
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface VectorMeta {
  model: string;
  dim: number;
  starts: number[];
}

/** Rebuildable binary cache of window embeddings in a profile directory (`search-vectors.bin` + `search-vectors.meta.json`). */
export function fileVectorCache(directory: string, model = GEMINI_EMBED_MODEL): VectorCache {
  const metaPath = join(directory, 'search-vectors.meta.json');
  const binPath = join(directory, 'search-vectors.bin');
  return {
    load() {
      if (!existsSync(metaPath) || !existsSync(binPath)) return undefined;
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<VectorMeta>;
        if (meta.model !== model || typeof meta.dim !== 'number' || !Array.isArray(meta.starts) || meta.dim <= 0) return undefined;
        const raw = readFileSync(binPath);
        const expectedBytes = meta.starts.length * meta.dim * 4;
        if (raw.byteLength !== expectedBytes) return undefined;
        const floats = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
        const vectors: Float32Array[] = [];
        for (let i = 0; i < meta.starts.length; i++) {
          vectors.push(floats.slice(i * meta.dim, (i + 1) * meta.dim));
        }
        return { starts: meta.starts, dim: meta.dim, vectors };
      } catch {
        return undefined;
      }
    },
    save(starts, dim, vectors) {
      try {
        const buf = new Float32Array(starts.length * dim);
        for (let i = 0; i < vectors.length; i++) buf.set(vectors[i].subarray(0, dim), i * dim);
        writeFileSync(binPath, Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength));
        atomicWrite(metaPath, JSON.stringify({ model, dim, starts }));
      } catch {
        // Cache is rebuildable; ignore write failures silently.
      }
    },
  };
}

/**
 * Optional Gemini `gemini-embedding-001` (Matryoshka dim=256) embedder backed by Pi's `google` provider key.
 * Returns `[]` cleanly when no Google key is configured or on network/quota failure so search falls back to BM25.
 */
export function createGeminiEmbedder(registry: Pick<ModelRegistry, 'getApiKeyForProvider'>, dim = GEMINI_EMBED_DIM): Embedder {
  return async (texts, task, signal) => {
    if (!texts.length) return [];
    const key = await registry.getApiKeyForProvider('google');
    if (!key) return [];
    const taskType = task === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_EMBED_MODEL}:batchEmbedContents?key=${encodeURIComponent(key)}`;
    const body = JSON.stringify({
      requests: texts.map(text => ({
        model: `models/${GEMINI_EMBED_MODEL}`,
        content: { parts: [{ text: text.slice(0, 2000) || ' ' }] },
        taskType,
        outputDimensionality: dim,
      })),
    });
    for (let attempt = 0; attempt <= EMBED_RETRY_DELAYS_MS.length; attempt++) {
      if (signal?.aborted) return [];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), EMBED_TIMEOUT_MS);
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: controller.signal,
        });
        if (response.ok) {
          const data = await response.json() as { embeddings?: { values?: number[] }[] };
          if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) return [];
          return data.embeddings.map(e => Float32Array.from(e.values ?? []));
        }
        if (!RETRYABLE_STATUS.has(response.status) || attempt >= EMBED_RETRY_DELAYS_MS.length) return [];
        const retryAfter = Number(response.headers.get('retry-after'));
        const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 10_000)
          : EMBED_RETRY_DELAYS_MS[attempt];
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        await sleep(delayMs, signal).catch(() => {});
        continue;
      } catch {
        if (attempt >= EMBED_RETRY_DELAYS_MS.length || signal?.aborted) return [];
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        await sleep(EMBED_RETRY_DELAYS_MS[attempt], signal).catch(() => {});
        continue;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
    return [];
  };
}
