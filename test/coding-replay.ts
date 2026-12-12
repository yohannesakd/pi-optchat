import { readFileSync } from 'node:fs';
import { record } from '../src/core/cache.ts';
import { KINDS } from '../src/core/memory.ts';

/** Explicit, pre-redacted input only. Never discover local histories or send the answer key. */
export function readCodingReplay(path: string) {
  const data: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!record(data) || !Array.isArray(data.records) || !data.records.length || !Array.isArray(data.probes) || !data.probes.length)
    throw new Error('Expected nonempty records and probes arrays');
  const records = data.records.map((row: unknown) => {
    if (!record(row) || typeof row.text !== 'string' || !row.text.trim()) throw new Error('Missing record text');
    const kind = KINDS.find(k => k === row.kind);
    if (!kind) throw new Error('Invalid memory kind');
    return { kind, text: row.text };
  });
  const probes = data.probes.map((row: unknown) => {
    if (!record(row) || typeof row.question !== 'string' || !row.question.trim() || typeof row.answer !== 'string' || !row.answer.trim())
      throw new Error('Expected question and answer strings');
    return { question: row.question, answer: row.answer };
  });
  return { records, probes };
}
