import { Type, type Static } from 'typebox';
import { flat, head, PAGE, partStart, type Memory } from './memory.ts';
import { loadImages } from './images.ts';
import { RANKED_SEARCH_DEFAULT_LIMIT, RANKED_SEARCH_MAX_LIMIT, rankedSearchPageAsync } from './retrieval.ts';
export const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });
export const SEARCH_PAGE = 20;
const SNIPPET = 200;

/** One page of exact substring hits, newest first, each with its id, view line, date and snippet around the first match; at most ~5 KB. */
export function searchPage(memory: Memory, text: string, before?: number, options: { role?: 'all' | 'user'; limit?: number; offset?: number } = {}) {
  const { role = 'all', limit = SEARCH_PAGE, offset = 0 } = options;
  const all = memory.search(text, before);
  const hits = role === 'user' ? all.filter(entry => entry.kind === 'user') : all;
  const older = before === undefined ? '' : 'older ';
  if (!hits.length) return `No ${older}messages contain "${text}".`;
  const startOffset = Math.max(0, offset);
  const pageLimit = Math.max(1, limit);
  if (startOffset >= hits.length) return `No more ${older}messages contain "${text}" at offset ${startOffset} (${hits.length} total).`;
  const page = hits.slice(startOffset, startOffset + pageLimit), needle = text.toLowerCase();
  const lines = page.map(entry => {
    // Cut the original text, whose match may span lines, and flatten only the cut.
    const text = memory.text(entry.i), at = Math.max(0, text.toLowerCase().indexOf(needle) - SNIPPET / 4);
    const snippet = flat(text.slice(at, at + SNIPPET).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, ''));
    // The live view, which may have folded since the turn's snapshot: its lines are built, so zoom always opens them.
    const line = memory.covering(entry.i); // Named only when the hit is inside a summary line.
    return `${entry.i}${line?.l ? ` (in ${partStart(line, memory.arity)}+${memory.arity ** line.l})` : ''} · ${new Date(entry.date).toString().slice(0, 21)} · ${head(entry)}: ${at ? '…' : ''}${snippet}${at + SNIPPET < text.length ? '…' : ''}`;
  });
  const more = startOffset + page.length < hits.length ? `\nOlder matches: search again with before: ${page[page.length - 1].i}.` : '';
  return `${hits.length} ${older}${hits.length === 1 ? 'message contains' : 'messages contain'} "${text}", newest first:\n${lines.join('\n')}${more}`;
}

const zoomParameters = Type.Object({ id: Type.Union([Type.Integer({ minimum: 0 }), Type.String({ minLength: 1 })]), n: Type.Optional(Type.Integer({ minimum: 1 })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: PAGE })) });

/** A page of a run's transcript, saying where the next one starts. */
export function runPage(text: string, offset = 0, limit = PAGE) {
  if (offset > text.length) throw new Error(`This transcript has ${text.length} characters; offset must be 0 to ${text.length}.`);
  // Never split a surrogate pair: a page starts on its first half and ends after its second.
  const from = /[\udc00-\udfff]/.test(text[offset] ?? '') ? offset - 1 : offset;
  let to = Math.min(text.length, from + limit);
  if (to < text.length && /[\ud800-\udbff]/.test(text[to - 1])) to += to - 1 === from ? 1 : -1;
  return `${text.slice(from, to)}\n[characters ${from}-${to} of ${text.length}${to < text.length ? `; go on with offset ${to}` : ''}]`;
}

/** `runs`, for a host with subagents, gives one's transcript by run id, live or finished, as the host writes it; undefined for
 * no such run. Without it, zoom says nothing of runs. */
export function memoryTools(memory: () => Memory, runs?: (id: string) => string | undefined) {
  return [
    { name: 'zoom', label: 'Zoom memory', description: `Open the line id+n of the view into its child summary lines; n = 1 (the default) gives the message whole. A message over ${PAGE.toLocaleString('en-US')} characters comes in pages; offset and limit (characters) read any part of it, and are not needed for a shorter one. A message's images come back with it.${runs ? ' zoom("<run id>") gives a subagent\'s whole chat so far, in the same pages.' : ''}`,
      parameters: zoomParameters,
      async execute(_id: string, { id, n = 1, offset, limit }: Static<typeof zoomParameters>) {
        if (typeof id === 'string') {
          const transcript = runs?.(id);
          if (transcript !== undefined) return result(runPage(transcript, offset, limit));
          // A model may quote a message id; eight digits can be a run id (Pi's are eight hex digits), so those never open a message.
          if (!/^\d+$/.test(id) || (runs && id.length === 8)) throw new Error(runs ? `No run ${id}.` : `No message ${id}.`);
        }
        const m = memory(), text = m.zoom(Number(id), n, offset, limit), page = result(text);
        // A message's images come back with its text, as read returns a PNG; summaries stay text.
        return n === 1 ? { ...page, content: [...page.content, ...await loadImages(m.store, text)] } : page;
      } },
    { name: 'date', label: 'Memory date', description: 'The date and time of message id.',
      parameters: Type.Object({ id: Type.Integer({ minimum: 0 }) }),
      async execute(_id: string, args: { id: number }) { return result(memory().date(args.id)); } },
  ] as const;
}

const searchParameters = Type.Object({
  text: Type.String({ minLength: 1 }),
  role: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('user')])),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: RANKED_SEARCH_MAX_LIMIT })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
  before: Type.Optional(Type.Integer({ minimum: 0 })),
  mode: Type.Optional(Type.Union([Type.Literal('ranked'), Type.Literal('excerpt'), Type.Literal('exact')])),
});

export const searchTool = (memory: () => Memory, defaultBefore?: () => number | undefined) => ({ name: 'search', label: 'Search memory',
  description: `Ranked hybrid search over original messages (default ${RANKED_SEARCH_DEFAULT_LIMIT} diversified hits with dates and neighbor context; paginate with offset, filter to user statements with role: "user", or restrict older hits with before: id; mode: "excerpt" returns focused original passages without neighbors; mode: "exact" does newest-first exact substring match). Use zoom(id, 1) to read a hit whole.`,
  parameters: searchParameters,
  async execute(_id: string, args: Static<typeof searchParameters>, signal?: AbortSignal) {
    const cutoff = defaultBefore?.();
    const before = args.before === undefined ? cutoff : cutoff === undefined ? args.before : Math.min(args.before, cutoff);
    if (args.mode === 'exact') return result(searchPage(memory(), args.text, before, { role: args.role, limit: args.limit, offset: args.offset }));
    return result(await rankedSearchPageAsync(memory(), args.text, { role: args.role, limit: args.limit, offset: args.offset, before, excerpts: args.mode === 'excerpt' }, signal));
  } });
