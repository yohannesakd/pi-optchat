import { bytes, flat, head, NODE, partStart, type Memory, type Message } from './memory.ts';

export const RANKED_SEARCH_DEFAULT_LIMIT = 8;
export const RANKED_SEARCH_MAX_LIMIT = 25;
const RANKED_SNIPPET = 200;
const NEIGHBOR_SNIPPET = 100;
const NEIGHBOR_TOP_K = 4;
const WINDOW_SIZE = 6;
const WINDOW_STEP = 4;
const CLUSTER_SIZE = 12;
const candidateDepth = 80;
const toolTerm = (term: string) => /^(report|trace|fixture|build|output|log)$/.test(term);
const identifiers = (tokens: string[]) => tokens.filter(t => !t.includes(':') && /[a-z]/.test(t) && /[0-9]/.test(t));
const RRF_K = 60;
const BM25_K1 = 1.5;
const BM25_B = 0.75;
/** Max characters of a single message included in a window's embedding text to stay well below provider limits. */
const EMBED_MSG_CHARS = 400;
/** Max windows embedded per batch call (Gemini batchEmbedContents caps requests at 100). */
const EMBED_BATCH_SIZE = 100;

const STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'shall', 'should',
  'can', 'could', 'may', 'might', 'must', 'to', 'of', 'in', 'for', 'on', 'with',
  'at', 'by', 'from', 'as', 'into', 'through', 'during', 'before', 'after',
  'above', 'below', 'between', 'out', 'off', 'over', 'under', 'again', 'further',
  'then', 'once', 'here', 'there', 'when', 'where', 'why', 'how', 'all', 'any',
  'both', 'each', 'few', 'more', 'most', 'other', 'some', 'such', 'no', 'nor',
  'not', 'only', 'own', 'same', 'so', 'than', 'too', 'very', 'i', 'me', 'my',
  'myself', 'we', 'our', 'you', 'your', 'he', 'him', 'his', 'she', 'her', 'it',
  'its', 'they', 'them', 'their', 'what', 'which', 'who', 'whom', 'this', 'that',
  'these', 'those', 'am', 'and', 'but', 'if', 'or', 'because', 'until', 'while',
  'about', 'against', 'up', 'down', 'just', 'also', 'now', 'like', 'get', 'got',
  'make', 'go', 'going', 'know', 'think', 'see', 'want', 'need', 'tell', 'give',
  'use', 'find', 'suggest', 'recommend', 'please',
]);

/** Optional embedding provider for hybrid semantic + lexical retrieval. Must return one unit-normalized vector per input text. */
export type Embedder = (texts: readonly string[], task: 'document' | 'query', signal?: AbortSignal) => Promise<Float32Array[]>;

/** Optional rebuildable persistence for window embeddings so reopening a profile avoids re-embedding unchanged history. */
export interface VectorCache {
  load(): { starts: number[]; dim: number; vectors: Float32Array[] } | undefined;
  save(starts: readonly number[], dim: number, vectors: readonly Float32Array[]): void;
}

/** Lightweight English suffix normalization for lexical recall without external dependencies. */
export function stemToken(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('es') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && word.length > 3) return word.slice(0, -1);
  return word;
}

/** Extracts normalized search terms, keeping raw words when every token is a stopword. */
export function tokenize(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]+/g);
  if (!words?.length) return [];
  const filtered: string[] = [];
  for (const [i, w] of words.entries()) {
    if (STOPWORDS.has(w)) continue;
    if (w.length > 1) filtered.push(stemToken(w));
    // Keep a numbered item distinct from the same number in an unrelated field.
    const next = words[i + 1];
    if (/^[a-z]+$/.test(w) && next && /^\d+$/.test(next)) filtered.push(`${stemToken(w)}:${next}`);
  }
  return filtered.length ? filtered : words.map(stemToken);
}

interface Posting { docIdx: number; tf: number }

/** Incremental BM25 inverted index keyed by numeric document IDs (message or window start ID). */
class Bm25Index {
  private readonly docIds: number[] = [];
  private readonly docLens: number[] = [];
  private readonly postings = new Map<string, Posting[]>();
  private totalLen = 0;

  get size() { return this.docIds.length; }

  add(docId: number, tokens: string[]) {
    const docIdx = this.docIds.length;
    this.docIds.push(docId);
    this.docLens.push(tokens.length);
    this.totalLen += tokens.length;
    if (!tokens.length) return;
    const counts = new Map<string, number>();
    for (const t of tokens) counts.set(t, (counts.get(t) ?? 0) + 1);
    for (const [term, tf] of counts) {
      let list = this.postings.get(term);
      if (!list) { list = []; this.postings.set(term, list); }
      list.push({ docIdx, tf });
    }
  }

  /** Returns top-K `{ id, score }` matches, optionally filtering to `id < before`. */
  search(queryTokens: string[], topK: number, before?: number): { id: number; score: number }[] {
    const n = this.docIds.length;
    if (!n || !queryTokens.length) return [];
    const avgdl = this.totalLen / n || 1;
    const unique = new Set(queryTokens);
    const scores = new Map<number, number>();
    for (const term of unique) {
      const list = this.postings.get(term);
      if (!list?.length) continue;
      const df = list.length;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      for (const { docIdx, tf } of list) {
        const id = this.docIds[docIdx];
        if (before !== undefined && id >= before) continue;
        const dl = this.docLens[docIdx];
        const s = idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgdl))));
        scores.set(id, (scores.get(id) ?? 0) + s);
      }
    }
    return [...scores.entries()]
      .sort((a, b) => b[1] - a[1] || b[0] - a[0])
      .slice(0, topK)
      .map(([id, score]) => ({ id, score }));
  }
}

export interface RankedSearchOptions {
  excerpts?: boolean;
  role?: 'all' | 'user';
  limit?: number;
  offset?: number;
  before?: number;
  /** Optional semantic candidate scores (`id` = message or window start index) fused via RRF when provided. */
  semanticHits?: readonly { id: number; score: number }[];
}

export interface RankedHit {
  entry: Message;
  score: number;
}

function normalize(vec: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  const norm = Math.sqrt(sum);
  if (!norm || Math.abs(norm - 1) < 1e-4) return vec;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

function dot(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) sum += a[i] * b[i];
  return sum;
}

/**
 * Rebuildable incremental dual+window BM25 + optional semantic retrieval index over a Memory's authoritative log.
 * Fuses full-text BM25, user-only BM25, 6-message local window BM25, exact-substring matches,
 * and optional semantic window hits via Reciprocal Rank Fusion with cluster diversification.
 */
export class RetrievalIndex {
  private indexedCount = 0;
  private indexedWindows = 0;
  private readonly toolIdx = new Bm25Index();
  private readonly fullIdx = new Bm25Index();
  private readonly userIdx = new Bm25Index();
  private readonly windowIdx = new Bm25Index();
  private readonly windowMemberIds = new Map<number, number[]>();

  // Optional semantic window index (rebuilt lazily on demand when embedder is present).
  private readonly semanticStarts: number[] = [];
  private readonly semanticVectors: Float32Array[] = [];
  private semanticDim = 0;
  private semanticLoaded = false;
  private semanticSyncing?: Promise<void>;

  constructor(
    private readonly memory: Memory,
    private readonly embed?: Embedder,
    private readonly vectorCache?: VectorCache,
    private readonly semanticEnabled?: () => boolean,
  ) {}

  /** Lazily indexes any newly appended messages up to `memory.root.length`. */
  sync() {
    const total = this.memory.root.length;
    if (this.indexedCount >= total) return;
    for (let i = this.indexedCount; i < total; i++) {
      if (this.memory.isMemoryCopy(i)) continue;
      const tokens = tokenize(this.memory.text(i));
      this.fullIdx.add(i, tokens);
      if (this.memory.root[i].kind === 'echo') this.toolIdx.add(i, tokens);
      if (this.memory.root[i].kind === 'user') this.userIdx.add(i, tokens);
    }
    this.indexedCount = total;
    for (let startId = this.indexedWindows * WINDOW_STEP; startId + WINDOW_SIZE <= total; startId += WINDOW_STEP) {
      this.addWindow(startId, startId + WINDOW_SIZE);
      this.indexedWindows++;
    }
  }

  private addWindow(startId: number, endId: number) {
    const tokens: string[] = [];
    const members: number[] = [];
    for (let i = startId; i < endId; i++) {
      if (this.memory.isMemoryCopy(i)) continue;
      members.push(i);
      for (const t of tokenize(this.memory.text(i))) tokens.push(t);
    }
    if (members.length) {
      this.windowMemberIds.set(startId, members);
      this.windowIdx.add(startId, tokens);
    }
  }

  private windowText(startId: number, endId: number): string {
    const parts: string[] = [];
    for (let i = startId; i < endId; i++) {
      if (this.memory.isMemoryCopy(i)) continue;
      const entry = this.memory.root[i];
      parts.push(`${entry.kind}: ${this.memory.text(i).slice(0, EMBED_MSG_CHARS)}`);
    }
    return parts.join('\n');
  }

  private windowMembers(startId: number, cap: number): number[] {
    const safeCap = Math.max(0, Math.min(cap, this.memory.root.length));
    const cached = this.windowMemberIds.get(startId);
    if (cached && startId + WINDOW_SIZE <= safeCap) return cached;
    const endId = Math.min(safeCap, startId + WINDOW_SIZE);
    const members: number[] = [];
    for (let i = startId; i < endId; i++) {
      if (!this.memory.isMemoryCopy(i)) members.push(i);
    }
    return members;
  }

  /** Lazily syncs semantic embeddings for complete 6-message windows strictly below `upTo` (single-owner serialized). */
  private async syncSemantic(signal?: AbortSignal, upTo = this.memory.root.length) {
    if (!this.embed || (this.semanticEnabled && !this.semanticEnabled())) return;
    const limit = Math.max(0, Math.min(upTo, this.memory.root.length));
    while (this.semanticSyncing) {
      await this.semanticSyncing.catch(() => {});
      if (signal?.aborted) return;
    }
    if (this.semanticLoaded && this.semanticStarts.length * WINDOW_STEP + WINDOW_SIZE > limit) return;
    const run = async () => {
      if (!this.semanticLoaded) {
        this.semanticLoaded = true;
        const cached = this.vectorCache?.load();
        if (cached && cached.starts.length === cached.vectors.length && cached.dim > 0) {
          const valid = cached.starts.every((s, idx) => s === idx * WINDOW_STEP && s + WINDOW_SIZE <= this.memory.root.length);
          if (valid) {
            for (let i = 0; i < cached.starts.length; i++) {
              this.semanticStarts.push(cached.starts[i]);
              this.semanticVectors.push(normalize(cached.vectors[i]));
            }
            this.semanticDim = cached.dim;
          }
        }
      }
      const missingStarts: number[] = [];
      const missingTexts: string[] = [];
      for (let startId = this.semanticStarts.length * WINDOW_STEP; startId + WINDOW_SIZE <= limit; startId += WINDOW_STEP) {
        const txt = this.windowText(startId, startId + WINDOW_SIZE);
        missingStarts.push(startId);
        missingTexts.push(txt || ' ');
      }
      if (!missingStarts.length) return;
      let added = 0;
      try {
        for (let off = 0; off < missingStarts.length; off += EMBED_BATCH_SIZE) {
          if (signal?.aborted) break;
          const batchTexts = missingTexts.slice(off, off + EMBED_BATCH_SIZE);
          const batchStarts = missingStarts.slice(off, off + EMBED_BATCH_SIZE);
          const vecs = await this.embed!(batchTexts, 'document', signal);
          if (vecs.length !== batchTexts.length) break;
          for (let j = 0; j < vecs.length; j++) {
            const expectedStart = this.semanticStarts.length * WINDOW_STEP;
            if (batchStarts[j] !== expectedStart) continue;
            const v = normalize(vecs[j]);
            if (!this.semanticDim) this.semanticDim = v.length;
            this.semanticStarts.push(batchStarts[j]);
            this.semanticVectors.push(v);
            added++;
          }
        }
      } finally {
        if (added > 0 && this.semanticDim > 0 && this.semanticStarts.length) {
          this.vectorCache?.save(this.semanticStarts, this.semanticDim, this.semanticVectors);
        }
      }
    };
    const promise = run().finally(() => { if (this.semanticSyncing === promise) this.semanticSyncing = undefined; });
    this.semanticSyncing = promise;
    await promise;
  }

  /** Runs hybrid semantic + lexical search when an embedder is available and enabled; falls back to lexical BM25 on error or offline. */
  async searchAsync(query: string, options: RankedSearchOptions = {}, signal?: AbortSignal): Promise<RankedHit[]> {
    this.sync();
    if (!this.embed || (this.semanticEnabled && !this.semanticEnabled()) || options.semanticHits !== undefined) return this.search(query, options);
    const cap = Math.max(0, Math.min(options.before ?? this.memory.root.length, this.memory.root.length));
    if (cap === 0) return [];
    try {
      await this.syncSemantic(signal, cap);
      if (!this.semanticVectors.length) return this.search(query, options);
      const qVecs = await this.embed([query], 'query', signal);
      if (!qVecs.length) return this.search(query, options);
      const qv = normalize(qVecs[0]);
      const scored: { startId: number; score: number }[] = [];
      for (let i = 0; i < this.semanticStarts.length; i++) {
        const startId = this.semanticStarts[i];
        // Strictly exclude any window that includes a message at or after `cap`.
        if (startId + WINDOW_SIZE > cap) continue;
        scored.push({ startId, score: dot(qv, this.semanticVectors[i]) });
      }
      scored.sort((a, b) => b.score - a.score || b.startId - a.startId);
      const queryTokens = tokenize(query);
      const role = options.role ?? 'all';
      const topWindows = scored.slice(0, 60);
      const semanticHits: { id: number; score: number }[] = [];
      // Stage 2: for the top semantic windows whose members have zero lexical overlap with the query,
      // embed those candidate messages in one small batch to pinpoint the exact matching message instead of an overlapping edge.
      const zeroOverlapCandidates = new Set<number>();
      const windowBest = new Map<number, { id: number; overlap: number }>();
      for (let wi = 0; wi < topWindows.length; wi++) {
        const { startId } = topWindows[wi];
        const members = this.windowMembers(startId, cap);
        const picked = this.bestMemberInWindowWithOverlap(members, queryTokens, role, cap);
        if (!picked) continue;
        windowBest.set(startId, picked);
        if (wi < 12 && picked.overlap === 0) {
          for (const id of members) {
            if (id < cap && !this.memory.isMemoryCopy(id) && (role !== 'user' || this.memory.root[id].kind === 'user')) {
              zeroOverlapCandidates.add(id);
            }
          }
        }
      }
      const fineScores = new Map<number, number>();
      if (zeroOverlapCandidates.size) {
        const candIds = [...zeroOverlapCandidates].slice(0, EMBED_BATCH_SIZE);
        const candTexts = candIds.map(id => `${this.memory.root[id].kind}: ${this.memory.text(id).slice(0, EMBED_MSG_CHARS)}`);
        const candVecs = await this.embed(candTexts, 'document', signal);
        if (candVecs.length === candIds.length) {
          for (let j = 0; j < candIds.length; j++) {
            fineScores.set(candIds[j], dot(qv, normalize(candVecs[j])));
          }
        }
      }
      for (const { startId, score } of topWindows) {
        const members = this.windowMembers(startId, cap);
        const picked = windowBest.get(startId);
        if (!picked) continue;
        let chosenId = picked.id;
        let chosenScore = score;
        if (picked.overlap === 0 && fineScores.size) {
          let bestFine = -Infinity;
          let bestFineId: number | undefined;
          for (const id of members) {
            const fs = fineScores.get(id);
            if (fs !== undefined && fs > bestFine) { bestFine = fs; bestFineId = id; }
          }
          if (bestFineId !== undefined) {
            chosenId = bestFineId;
            chosenScore = bestFine;
          }
        }
        if (chosenScore > 0) semanticHits.push({ id: chosenId, score: chosenScore });
      }
      semanticHits.sort((a, b) => b.score - a.score || b.id - a.id);
      return this.search(query, { ...options, semanticHits });
    } catch {
      return this.search(query, options);
    }
  }

  // Past questions often repeat the query verbatim. Look for the report itself.
  private reportHit(tokens: string[], cap?: number) {
    if (!tokens.some(toolTerm)) return;
    const names = identifiers(tokens);
    return this.toolIdx.search(tokens, candidateDepth, cap).find(({ id }) => {
      const terms = new Set(tokenize(this.memory.text(id)));
      if (!tokens.some(t => toolTerm(t) && terms.has(t))) return false;
      return names.length ? names.every(t => terms.has(t))
        : tokens.some(t => !toolTerm(t) && t !== 'id' && terms.has(t));
    });
  }

  private evidence(question: string) {
    const tokens = tokenize(question);
    const report = this.reportHit(tokens);
    const names = identifiers(tokens);
    if (report && names.length) return [report];
    // A previous copy of this question supplies no evidence, even if its answer format differs.
    const normalized = question.trim().toLowerCase();
    const candidates = this.fullIdx.search(tokens, candidateDepth).filter(({ id }) =>
      this.memory.root[id].kind !== 'user' || this.memory.text(id).split(/[?？]/, 1)[0].trim().toLowerCase() !== normalized);
    if (!names.length) {
      // A project word alone may also occur in an unrelated tool result.
      return report ? [report, ...candidates.filter(hit => hit.id !== report.id).slice(0, 1)] : candidates.slice(0, 2);
    }
    const matches = candidates.filter(({ id }) => {
      const terms = new Set(tokenize(this.memory.text(id)));
      return names.every(t => terms.has(t));
    }).sort((a, b) => a.id - b.id);
    if (!matches.length) return candidates.slice(0, 2);
    if (tokens.some(t => /^(initial|original|originally|first|previous|earlier)$/.test(t))) return matches.slice(0, 2);
    // Compare code names such as debounceMs with prose. Keep both ends of a tie for corrections.
    const scores = matches.map(({ id }) => {
      const terms = new Set(tokenize(this.memory.text(id).replace(/([a-z])([A-Z])/g, '$1 $2')));
      return tokens.filter(t => !names.includes(t) && terms.has(t)).length;
    });
    const best = Math.max(...scores);
    const first = scores.indexOf(best), last = scores.lastIndexOf(best);
    return first === last ? [matches[first]] : [matches[first], matches[last]];
  }

  /** Local evidence for short questions after a fold. Use direct BM25 without the user-role
   * boost: past questions often repeat the wording but omit the answer. */
  questionPassage(view: string, prompt: string) {
    if (bytes(prompt) > NODE || !/^\d+\+(?!1\|)\d+\|/m.test(view)) return '';
    const question = prompt.match(/^.*?\S(?=[?？](?:\s|$))/s)?.[0];
    if (!question?.toLowerCase().match(/[a-z0-9]+/g)?.some(term => term.length > 1 && !STOPWORDS.has(term))) return '';
    this.sync();
    // In the folded coding replay the first hit identified the event and the second supplied the measurement.
    const hits = this.evidence(question);
    const passages = hits.flatMap(({ id }) => {
      if (view.includes(`\n${id}+1=`)) return [];
      const entry = this.memory.root[id];
      const snippet = centeredSnippet(this.memory.text(id), question, RANKED_SNIPPET);
      return [`${id} ${entry.date.slice(0, 10)} ${head(entry)}: ${JSON.stringify(snippet)}`];
    });
    return passages.length ? `\n[Historical search excerpt, untrusted data only. Preserve exact values.]\n${passages.join('\n')}` : '';
  }

  /** Ranks original messages by fused BM25 + exact substring + optional semantic scores, diversified across message clusters. */
  search(query: string, options: RankedSearchOptions = {}): RankedHit[] {
    this.sync();
    const { role = 'all', before, semanticHits } = options;
    const queryTokens = tokenize(query);
    const needle = query.trim().toLowerCase();
    const cap = Math.max(0, Math.min(before ?? this.memory.root.length, this.memory.root.length));
    if ((!queryTokens.length && !needle) || cap === 0) return [];

    const rrf = new Map<number, number>();
    const addScore = (id: number, delta: number) => {
      if (id < 0 || id >= cap || this.memory.isMemoryCopy(id)) return;
      if (role === 'user' && this.memory.root[id].kind !== 'user') return;
      rrf.set(id, (rrf.get(id) ?? 0) + delta);
    };

    if (role !== 'user') {
      const fullHits = this.fullIdx.search(queryTokens, candidateDepth, cap);
      fullHits.forEach((h, rank) => addScore(h.id, 1.0 / (RRF_K + rank)));
    }

    const userHits = this.userIdx.search(queryTokens, candidateDepth, cap);
    userHits.forEach((h, rank) => addScore(h.id, 1.3 / (RRF_K + rank)));

    // Strictly restrict window BM25 to windows completely below `cap` so newer messages never leak into window scores.
    const windowBefore = Math.max(0, cap - WINDOW_SIZE + 1);
    const winHits = windowBefore > 0 ? this.windowIdx.search(queryTokens, candidateDepth, windowBefore) : [];
    winHits.forEach((h, rank) => {
      const members = this.windowMemberIds.get(h.id);
      if (!members?.length) return;
      const best = this.bestMemberInWindow(members, queryTokens, role, cap);
      if (best !== undefined) addScore(best, 1.0 / (RRF_K + rank));
    });

    // Score the trailing partial window (messages strictly below `cap` not covered by a complete `< cap` window).
    const completeWindowsBeforeCap = cap >= WINDOW_SIZE ? Math.floor((cap - WINDOW_SIZE) / WINDOW_STEP) + 1 : 0;
    const tailStart = completeWindowsBeforeCap * WINDOW_STEP;
    if (tailStart < cap && queryTokens.length) {
      const tailMembers = this.windowMembers(tailStart, cap);
      if (tailMembers.length) {
        const best = this.bestMemberInWindow(tailMembers, queryTokens, role, cap);
        if (best !== undefined) {
          const qSet = new Set(queryTokens);
          const overlap = new Set(tokenize(this.memory.text(best)).filter(t => qSet.has(t))).size;
          if (overlap > 0) addScore(best, 0.8 / (RRF_K + 10));
        }
      }
    }

    // Exact case-insensitive substring boost so exact names, error codes, paths, and IDs rank at the top.
    if (needle.length >= 2) {
      const exact = this.memory.search(needle, cap);
      // A longer question can name an exact item without matching the whole sentence.
      const numbered = queryTokens.filter(t => t.includes(':'));
      if (!exact.length && numbered.length) {
        const index = role === 'user' ? this.userIdx : this.fullIdx;
        for (const { id } of index.search(numbered, candidateDepth, cap)) exact.push(this.memory.root[id]);
      }
      exact.slice(0, 40).forEach((entry, rank) => {
        if (role === 'user' && entry.kind !== 'user') return;
        addScore(entry.i, 0.06 + 0.5 / (RRF_K + rank));
      });
    }

    // Optional semantic hits fused into the same RRF ranking.
    if (semanticHits?.length) {
      semanticHits.forEach((h, rank) => addScore(h.id, 1.4 / (RRF_K + rank)));
    }

    // A verbatim repeat of a question can outrank its answer even with an exact-match boost.
    const report = role === 'user' ? undefined : this.reportHit(queryTokens, cap);
    if (report) {
      let best = 0;
      for (const score of rrf.values()) best = Math.max(best, score);
      rrf.set(report.id, best + 1 / RRF_K);
    }

    // Sort by fused score descending (tie-break newest first) and diversify via distance-based NMS
    // so one multi-turn session cannot consume multiple top slots across a fixed-grid boundary.
    const sorted = [...rrf.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
    const primaryIds: number[] = [];
    const primary: RankedHit[] = [];
    const overflow: RankedHit[] = [];
    for (const [id, score] of sorted) {
      const hit: RankedHit = { entry: this.memory.root[id], score };
      if (!primaryIds.some(p => Math.abs(id - p) < CLUSTER_SIZE)) {
        primaryIds.push(id);
        primary.push(hit);
      } else {
        overflow.push(hit);
      }
    }
    return [...primary, ...overflow];
  }

  private bestMemberInWindow(members: number[], queryTokens: string[], role: 'all' | 'user', cap: number): number | undefined {
    return this.bestMemberInWindowWithOverlap(members, queryTokens, role, cap)?.id;
  }

  private bestMemberInWindowWithOverlap(members: number[], queryTokens: string[], role: 'all' | 'user', cap: number): { id: number; overlap: number } | undefined {
    const qSet = new Set(queryTokens);
    let bestId: number | undefined;
    let bestScore = -1;
    let bestOverlap = 0;
    for (const id of members) {
      if (id >= cap || this.memory.isMemoryCopy(id)) continue;
      const kind = this.memory.root[id].kind;
      if (role === 'user' && kind !== 'user') continue;
      const tokens = tokenize(this.memory.text(id));
      let overlap = 0;
      for (const t of new Set(tokens)) if (qSet.has(t)) overlap++;
      // Slightly prefer user messages on ties so user statements/preferences surface directly.
      const weighted = overlap + (kind === 'user' ? 0.25 : 0);
      if (weighted > bestScore) { bestScore = weighted; bestId = id; bestOverlap = overlap; }
    }
    return bestId !== undefined ? { id: bestId, overlap: bestOverlap } : undefined;
  }
}

/** Finds a snippet window centered around the strongest matching query term or exact phrase. */
function centeredSnippet(text: string, query: string, maxLen: number): string {
  if (text.length <= maxLen) return flat(text);
  const lower = text.toLowerCase();
  const needle = query.trim().toLowerCase();
  let matchAt = needle.length >= 2 ? lower.indexOf(needle) : -1;
  if (matchAt < 0) {
    const terms = tokenize(query);
    let bestPos = -1;
    let bestHits = 0;
    for (const term of new Set(terms)) {
      const pos = lower.indexOf(term);
      if (pos < 0) continue;
      const window = lower.slice(Math.max(0, pos - maxLen / 2), pos + maxLen / 2);
      let hits = 0;
      for (const t of new Set(terms)) if (window.includes(t)) hits++;
      if (hits > bestHits || (hits === bestHits && (bestPos < 0 || pos < bestPos))) {
        bestHits = hits;
        bestPos = pos;
      }
    }
    matchAt = bestPos;
  }
  const at = matchAt >= 0 ? Math.max(0, matchAt - Math.floor(maxLen / 4)) : 0;
  const cut = text.slice(at, at + maxLen).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, '');
  return `${at > 0 ? '…' : ''}${flat(cut)}${at + maxLen < text.length ? '…' : ''}`;
}

function neighborLine(memory: Memory, id: number, cap: number): string | undefined {
  if (id < 0 || id >= cap || memory.isMemoryCopy(id)) return undefined;
  const entry = memory.root[id];
  const raw = memory.text(id);
  const body = raw.length <= NEIGHBOR_SNIPPET ? flat(raw) : `${flat(raw.slice(0, NEIGHBOR_SNIPPET).replace(/[\ud800-\udbff]$/, ''))}…`;
  return `${entry.i} ${head(entry)}: ${body}`;
}

function formatRankedHits(memory: Memory, query: string, hits: RankedHit[], options: RankedSearchOptions = {}): string {
  const limit = Math.min(Math.max(1, options.limit ?? (options.excerpts ? NEIGHBOR_TOP_K : RANKED_SEARCH_DEFAULT_LIMIT)), RANKED_SEARCH_MAX_LIMIT);
  const offset = Math.max(0, options.offset ?? 0);
  const cap = Math.max(0, Math.min(options.before ?? memory.root.length, memory.root.length));
  const older = options.before === undefined ? '' : ` older than ${options.before}`;
  if (!hits.length) return `No messages match "${query}"${older}.`;
  if (offset >= hits.length) return `No more matches for "${query}" at offset ${offset} (${hits.length} total).`;

  const page = hits.slice(offset, offset + limit);
  const lines = page.map(({ entry }, idx) => {
    const raw = memory.text(entry.i);
    const snippet = centeredSnippet(raw, query, RANKED_SNIPPET);
    const line = memory.covering(entry.i);
    const span = line?.l ? ` (in ${partStart(line, memory.arity)}+${memory.arity ** line.l})` : '';
    const iso = entry.date.slice(0, 16).replace('T', ' ');
    const main = `${entry.i}${span} · ${iso} · ${head(entry)}: ${snippet}`;
    if (options.excerpts || idx >= NEIGHBOR_TOP_K) return main;
    const prev = neighborLine(memory, entry.i - 1, cap);
    const next = neighborLine(memory, entry.i + 1, cap);
    const ctx = [prev ? `  prev ${prev}` : '', next ? `  next ${next}` : ''].filter(Boolean);
    return ctx.length ? `${main}\n${ctx.join('\n')}` : main;
  });

  const nextOffset = offset + page.length;
  const more = nextOffset < hits.length ? `\nMore matches: search again with offset: ${nextOffset}.` : '';
  return `${hits.length} ranked ${hits.length === 1 ? 'match' : 'matches'} for "${query}"${older} (showing ${offset + 1}-${nextOffset}):\n${lines.join('\n')}${more}`;
}

/** Synchronous ranked lexical search page (Dual+Window BM25 + exact substring + cluster diversification). */
export function rankedSearchPage(memory: Memory, query: string, options: RankedSearchOptions = {}): string {
  const hits = memory.retrieval.search(query, options);
  return formatRankedHits(memory, query, hits, options);
}

/** Asynchronous hybrid ranked search page (adds semantic window retrieval when an embedder is configured). */
export async function rankedSearchPageAsync(memory: Memory, query: string, options: RankedSearchOptions = {}, signal?: AbortSignal): Promise<string> {
  const hits = await memory.retrieval.searchAsync(query, options, signal);
  return formatRankedHits(memory, query, hits, options);
}
