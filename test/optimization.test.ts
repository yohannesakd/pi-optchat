import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { Memory } from '../src/memory.ts';
import { exportBrowser } from '../src/browser.ts';
import { createCompressor, parseQuotaPaceUntil } from '../src/core/compactor.ts';
import { cachePayload } from '../src/core/cache.ts';
import { COMPACT, COMPACT_MERGE } from '../src/core/prompts.ts';
import { rankedSearchPage, rankedSearchPageAsync } from '../src/core/retrieval.ts';
import { searchTool } from '../src/core/tools.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

function fakeModel(api: 'anthropic-messages' = 'anthropic-messages') {
  return {
    id: 'fake-haiku',
    name: 'Fake Haiku',
    provider: 'anthropic',
    api,
    baseUrl: 'https://invalid.local',
    reasoning: false,
    input: ['text'] as ('text' | 'image')[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 1000,
  };
}

test('ranked search ranks multi-term hits with cluster diversification, role filtering, pagination, neighbor context, and excludes memory copies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-ranked-'));
  const memory = new Memory(dir, async () => 'user: unrelated summary about Lisbon', () => {});
  try {
    // Cluster 0: target evidence split across adjacent messages (mirrors coffee creamer -> Target)
    memory.append('user', 'I use the Cartwheel app from Target for household savings.', '2023-05-29T13:28:00.000Z');
    memory.append('talk', 'Target Cartwheel is great for saving money on groceries and household items.', '2023-05-29T13:29:00.000Z');
    memory.append('user', 'I actually redeemed a $5 coupon on coffee creamer last Sunday.', '2023-05-29T13:30:00.000Z');
    memory.append('talk', 'Nice surprise getting $5 off coffee creamer!', '2023-05-29T13:31:00.000Z');
    // Filler clusters with repeated noisy occurrences of "coupon" in assistant replies
    for (let i = 0; i < 18; i++) {
      memory.append(i % 2 ? 'talk' : 'user', i % 2 ? `Assistant note ${i} about general grocery coupon tips` : `User chat ${i} about weather`);
    }
    // Cluster 4: second session mentioning Target coupons
    memory.append('user', 'I saved another coupon at Target on coffee beans.', '2023-06-02T10:00:00.000Z');
    memory.append('talk', 'Great savings on coffee beans.', '2023-06-02T10:01:00.000Z');
    // Memory copy messages must never appear in ranked search results
    memory.append('tool', 'search {"text":"coffee creamer coupon"}');
    memory.append('echo', 'search: 1 ranked match\n2 · user: coffee creamer coupon');

    await memory.settle(undefined, 'tree');

    const page = rankedSearchPage(memory, 'coupon coffee creamer');
    assert.match(page, /^(\d+) ranked matches for "coupon coffee creamer"/);
    // Message 2 must be ranked #1, and its prev neighbor (msg 1) must surface "Target" immediately.
    const lines = page.split('\n');
    assert.match(lines[1], /^2 · 2023-05-29 13:30 · user: .*coffee creamer/);
    assert.match(lines[2], /^\s+prev 1 talk: .*Target Cartwheel/);
    assert.doesNotMatch(page, /search: 1 ranked match/, 'memory copies are excluded');
    assert.doesNotMatch(page, /Lisbon/, 'summaries are excluded');

    // role: "user" returns only user messages
    const userOnly = rankedSearchPage(memory, 'coupon', { role: 'user', limit: 5 });
    const hitLines = userOnly.split('\n').slice(1).filter(l => /^\d+/.test(l));
    assert.ok(hitLines.length >= 2);
    assert.ok(hitLines.every(l => l.includes(' · user: ')), 'role=user filters out talk hits');

    // offset pagination
    const p1 = rankedSearchPage(memory, 'coupon', { limit: 2, offset: 0 });
    assert.match(p1, /More matches: search again with offset: 2\./);
    const p2 = rankedSearchPage(memory, 'coupon', { limit: 2, offset: 2 });
    assert.match(p2, /\(showing 3-/);
  } finally {
    await memory.close();
    removeDir(dir);
  }
});

test('hybrid semantic search fuses embedder hits with BM25 and degrades cleanly if embedder fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-hybrid-'));
  let failEmbed = false;
  let savedCache: { starts: number[]; dim: number; vectors: Float32Array[] } | undefined;
  const embed = async (texts: readonly string[], task: 'document' | 'query') => {
    if (failEmbed) throw new Error('offline');
    return texts.map(t => {
      const lower = t.toLowerCase();
      // Construct a 2D embedding where photography/camera/sony align on axis 0 and comedy/netflix/movie align on axis 1.
      const photo = /sony|camera|lens|photo|tripod/.test(lower) ? 1 : 0;
      const movie = /comedy|netflix|stand-up|show|movie|watch/.test(lower) ? 1 : 0;
      if (task === 'query' && !photo && !movie) return Float32Array.from([0, 0]);
      return Float32Array.from([photo, movie]);
    });
  };
  const vectorCache = {
    load: () => savedCache,
    save: (starts: readonly number[], dim: number, vectors: readonly Float32Array[]) => {
      savedCache = { starts: [...starts], dim, vectors: vectors.map(v => Float32Array.from(v)) };
    },
  };
  const memory = new Memory(dir, async () => 'summary', () => {}, undefined, 8, 10_000, { embed, vectorCache });
  try {
    memory.append('user', 'I want a flash for my Sony A7R IV and 24-70mm lens.');
    memory.append('talk', 'The Godox V1 works well with Sony.');
    memory.append('user', 'Also looking for a sturdy tripod.');
    memory.append('talk', 'Gitzo tripods are solid.');
    memory.append('user', 'Unrelated chat about cooking pasta.');
    memory.append('talk', 'Boil salted water.');
    memory.append('user', 'As an aspiring stand-up comedian, I love storytelling specials on Netflix.');
    memory.append('talk', 'Check out narrative comedy specials.');
    memory.append('user', 'Going to a writing workshop Friday.');
    memory.append('talk', 'Have fun at the workshop.');
    memory.append('user', 'More filler chat 1.');
    memory.append('talk', 'Filler reply 1.');

    // Query shares ZERO lexical tokens with "stand-up comedian / Netflix", yet semantic fusion finds msg 6!
    const res = await rankedSearchPageAsync(memory, 'recommend a show or movie to watch tonight', { role: 'user' });
    assert.match(res, /stand-up comedian.*Netflix/, 'semantic window fusion surfaces conceptual preference hit');
    assert.ok(savedCache && savedCache.starts.length >= 2, 'window embeddings persisted to rebuildable cache');

    // Graceful fallback when embedder throws
    failEmbed = true;
    const fallback = await rankedSearchPageAsync(memory, 'Sony lens', { role: 'user' });
    assert.match(fallback, /Sony A7R IV/, 'falls back to local BM25 when embedder fails');

    // searchTool supports exact mode too
    const tool = searchTool(() => memory);
    const exact = await tool.execute('t1', { text: 'Sony A7R IV', mode: 'exact' });
    assert.match(exact.content[0].text, /1 message contains "Sony A7R IV"/);
  } finally {
    await memory.close();
    removeDir(dir);
  }
});

test('Memory summarizes long search echo deterministically with 0 compactor calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-search-reuse-'));
  let compCalls = 0;
  const memory = new Memory(dir, async () => { compCalls++; return 'summary'; }, () => {});
  try {
    memory.append('user', 'Find my target notes.');
    memory.append('tool', 'search {"text":"target","role":"user"}');
    const hugeResults = 'search: 20 ranked matches for "target" (showing 1-12):\n' +
      Array.from({ length: 12 }, (_, i) => `${i * 10} · 2023-05-29 13:30 · user: ${'long result body '.repeat(25)}`).join('\n');
    memory.append('echo', hugeResults);
    await memory.settle(undefined, 'tree');
    // Only the parent merge (if needed) or 0 leaf calls for the huge search echo: leaf 2 must use deterministic searchSummary!
    const leaf = memory.summary({ l: 0, i: 2 });
    assert.ok(leaf, 'leaf summary exists for search echo');
    assert.match(leaf, /^echo: search\("target", role=user\) -> 20 ranked matches for "target"/);
    assert.match(leaf, /\[ids: 0,10,20,30/);
    // Verify 0 compactor LLM calls were needed for the search echo leaf itself (all 3 messages are short or reused; only 1 merge of 0+1).
    assert.equal(compCalls, 0, 'no compactor call for short leaves or reused search echo');
  } finally {
    await memory.close();
    removeDir(dir);
  }
});

test('4-ary tree merges 4 siblings per node, supports zoom(id, 4) and zoom(id, 16), persists arity, and reuses 4-child zoom echoes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-k4-'));
  const mergeInputs: { l: number; i: number; lines: number; context: string }[] = [];
  const pad = 'd'.repeat(160);
  const memory = new Memory(dir, async (input) => {
    if (input.part.l > 0) mergeInputs.push({ l: input.part.l, i: input.part.i, lines: input.source.split('\n').length, context: input.context });
    return `sum(l${input.part.l},i${input.part.i}) ${pad}`;
  }, () => {}, 2400, 8, 10_000, { arity: 4, contextFreeMerges: true });
  try {
    for (let i = 0; i < 16; i++) memory.append('user', `msg ${i} ${'x'.repeat(600)}`);
    await memory.settle(undefined, 'tree');

    assert.equal(memory.arity, 4);
    // 16 leaves + 4 level-1 merges + 1 level-2 root = 21 total nodes (vs 31 for binary!)
    assert.equal(memory.tree.size, 21);
    assert.equal(mergeInputs.length, 5);
    assert.ok(mergeInputs.every(m => m.lines === 4), 'every merge receives 4 child lines');
    assert.ok(mergeInputs.every(m => m.context === ''), 'contextFreeMerges omits <chat> on upper merges');

    const z16 = memory.zoom(0, 16);
    assert.equal(z16.split('\n').length, 4);
    assert.match(z16, /^0\+4\|sum\(l1,i0\) /);
    assert.match(z16, /\n12\+4\|sum\(l1,i3\) /);
    assert.throws(() => memory.zoom(0, 2), /power of 4/);

    // Reopening the same directory automatically preserves arity = 4 from view.json
    await memory.close();
    const reopened = await Memory.open(dir, async () => 'unexpected', { warn: () => {} });
    try {
      assert.equal(reopened.arity, 4);
      assert.equal(reopened.zoom(0, 16), z16);
    } finally {
      await reopened.close();
    }
  } finally {
    await memory.close();
    removeDir(dir);
  }
});

test('compactor uses COMPACT_MERGE and cacheRetention none for context-free upper merges, and caches contextual leaves', async () => {
  const calls: { system?: string; retention?: string; hasOnPayload: boolean; blocks: number }[] = [];
  const comp = createCompressor({
    model: () => ({
      model: fakeModel(),
      stream: (_model, context: Context, options?: SimpleStreamOptions) => {
        const userMsg = context.messages[0];
        const blocks = Array.isArray(userMsg.content) ? userMsg.content.length : 1;
        calls.push({ system: context.systemPrompt, retention: options?.cacheRetention, hasOnPayload: typeof options?.onPayload === 'function', blocks });
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = {
          role: 'assistant',
          content: [{ type: 'text', text: 'user: compact summary' }],
          api: 'anthropic-messages',
          provider: 'anthropic',
          model: 'fake-haiku',
          timestamp: Date.now(),
          stopReason: 'stop',
          usage: emptyUsage(),
        };
        queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
        return stream;
      },
    }),
    retryable: () => false,
  });

  // Contextual leaf (l = 0)
  await comp({ context: '<chat>\n0+1|user: hi\n</chat>', source: 'user: ' + 'detail '.repeat(120), part: { l: 0, i: 1 }, images: [] }, new AbortController().signal);
  // Context-free upper merge (l = 1, arity = 4)
  await comp({ context: '', source: ['a'.repeat(200), 'b'.repeat(200), 'c'.repeat(200), 'd'.repeat(200)].join('\n'), part: { l: 1, i: 0 }, arity: 4, images: [] }, new AbortController().signal);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].system, COMPACT);
  assert.equal(calls[0].retention, 'short');
  assert.equal(calls[0].hasOnPayload, true);
  assert.equal(calls[0].blocks, 2);

  assert.equal(calls[1].system, COMPACT_MERGE);
  assert.equal(calls[1].retention, 'none');
  assert.equal(calls[1].hasOnPayload, false);
  assert.equal(calls[1].blocks, 1);
});

test('parseQuotaPaceUntil parses retry-after and low remaining rate-limit headers, and cachePayload supports optional 1h ttl', () => {
  const now = 1_000_000;
  assert.equal(parseQuotaPaceUntil({ 'Retry-After': '3' }, now), now + 3000);
  assert.equal(parseQuotaPaceUntil({ 'anthropic-ratelimit-requests-remaining': '1', 'anthropic-ratelimit-requests-reset': new Date(now + 2500).toISOString() }, now), now + 2500);
  assert.equal(parseQuotaPaceUntil({ 'anthropic-ratelimit-requests-remaining': '50' }, now), undefined);

  const payload = {
    system: [{ type: 'text', text: 'System prompt' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: '<chat>\n0+1|a\n1+1|b\n2+1|c\n3+1|d\n4+1|e\n</chat>' }] }],
  };
  cachePayload(payload, { system: true, ttl: '1h' });
  assert.deepEqual((payload.system[0] as Record<string, unknown>).cache_control, { type: 'ephemeral', ttl: '1h' });
});

test('cachePayload places view cache marks strictly before unbuilt placeholder blocks while preserving trailing context lines', () => {
  const view = [
    '<chat>',
    '0+1|user: built 0',
    '1+1|talk: built 1',
    '2+1|user: built 2',
    '3+1|talk: built 3',
    '4+1|user: built 4',
    '5+1|talk: built 5',
    '6+1|user: built 6',
    '7+1|(not summarized yet: zoom it)',
    '8+1|tool: read foo.ts',
    '9+1|(not summarized yet: zoom it)',
    '</chat>',
  ].join('\n');
  const payload = {
    system: [{ type: 'text', text: 'Compactor prompt' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: view }, { type: 'text', text: '\n\nCompaction task' }] }],
  };
  cachePayload(payload, { end: false, system: true });
  const blocks = payload.messages[0].content as Array<{ text: string; cache_control?: unknown }>;
  const markedBlocks = blocks.filter(b => b.cache_control !== undefined);
  assert.equal(markedBlocks.length, 1);
  assert.ok(!markedBlocks[0].text.includes('(not summarized yet'), 'marked block must not include transient unbuilt placeholders');
  assert.match(markedBlocks[0].text, /6\+1\|user: built 6/, 'mark sits on last fully built 4-line block before unbuilt lines');
  assert.ok(blocks.some(b => b.text.includes('8+1|tool: read foo.ts')), 'built lines after an unbuilt line are still sent to the model');
});

test('4-ary tree recovers exact arity and ranges when view.json is missing, corrupt, or stale, and exports 4-ary browser data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-k4-recover-'));
  const pad = 'd'.repeat(160);
  const memory = new Memory(dir, async (input) => `sum(l${input.part.l},i${input.part.i}) ${pad}`, () => {}, 2400, 8, 10_000, { arity: 4, contextFreeMerges: true });
  try {
    for (let i = 0; i < 16; i++) memory.append('user', `msg ${i} ${'x'.repeat(600)}`);
    await memory.settle(undefined, 'tree');
    const expectedZ16 = memory.zoom(0, 16);
    assert.equal(memory.tree.size, 21);

    // Export browser HTML and verify arity=4 and complete holder coverage for all 16 messages
    const htmlPath = exportBrowser(memory, 'k4-test', dir);
    const html = readFileSync(htmlPath, 'utf8');
    const dataMatch = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(html);
    assert.ok(dataMatch, 'browser export embeds JSON data');
    const data = JSON.parse(dataMatch[1]) as { arity: number; view: Array<{ l: number; i: number }>; root: unknown[] };
    assert.equal(data.arity, 4);
    for (let m = 0; m < 16; m++) {
      const holder = data.view.find(p => p.i * (data.arity ** p.l) <= m && m < (p.i + 1) * (data.arity ** p.l));
      assert.ok(holder, `message ${m} has a valid 4-ary holder in browser view`);
    }
    await memory.close();

    // Case 1: missing view.json — reopening even without explicit arity recovers arity=4 from tree logs
    rmSync(join(dir, 'view.json'));
    const fromMissing = await Memory.open(dir, async () => 'unexpected', { warn: () => {} });
    try {
      assert.equal(fromMissing.arity, 4);
      assert.equal(fromMissing.tree.size, 21);
      assert.equal(fromMissing.zoom(0, 16), expectedZ16);
    } finally {
      await fromMissing.close();
    }

    // Case 2: corrupt view.json
    writeFileSync(join(dir, 'view.json'), '{not-json');
    const fromCorrupt = await Memory.open(dir, async () => 'unexpected', { warn: () => {}, arity: 4 });
    try {
      assert.equal(fromCorrupt.arity, 4);
      assert.equal(fromCorrupt.tree.size, 21);
      assert.equal(fromCorrupt.zoom(0, 16), expectedZ16);
    } finally {
      await fromCorrupt.close();
    }

    // Case 3: stale view.json with mismatched arity=2
    const warnings: string[] = [];
    writeFileSync(join(dir, 'view.json'), JSON.stringify({ arity: 2, parts: [[0, 0]], merging: false }));
    const fromStale = await Memory.open(dir, async () => 'unexpected', { warn: w => warnings.push(w) });
    try {
      assert.equal(fromStale.arity, 4);
      assert.equal(fromStale.tree.size, 21);
      assert.equal(fromStale.zoom(0, 16), expectedZ16);
      assert.ok(warnings.some(w => w.includes('arity')));
    } finally {
      await fromStale.close();
    }
  } finally {
    await memory.close();
    removeDir(dir);
  }
});

test('search respects semantic opt-in, strict before/cutoff bounds, exact-mode filters, and serialized concurrent embedding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-search-bounds-'));
  let semanticOn = false;
  let embedCalls = 0;
  let savedCache: { starts: number[]; dim: number; vectors: Float32Array[] } | undefined;
  const embed = async (texts: readonly string[], _task: 'document' | 'query') => {
    embedCalls++;
    await new Promise(resolve => setTimeout(resolve, 15));
    return texts.map(t => Float32Array.from([/comedy|netflix|watch/i.test(t) ? 1 : 0, /alpha/i.test(t) ? 1 : 0]));
  };
  const vectorCache = {
    load: () => savedCache,
    save: (starts: readonly number[], dim: number, vectors: readonly Float32Array[]) => {
      savedCache = { starts: [...starts], dim, vectors: vectors.map(v => Float32Array.from(v)) };
    },
  };
  const memory = new Memory(dir, async () => 'summary', () => {}, undefined, 8, 10_000, {
    embed,
    vectorCache,
    semanticSearch: () => semanticOn,
  });
  try {
    for (let i = 0; i < 6; i++) memory.append(i % 2 === 0 ? 'user' : 'talk', `alpha item ${i}`);
    // Message 6+ represents newer/current-turn messages that must NEVER leak when before=6
    memory.append('user', 'Question: what alpha item did I mention? SECRET_CURRENT_TURN');
    memory.append('talk', 'reply 7');
    memory.append('user', 'stand-up comedy on Netflix');
    memory.append('talk', 'reply 9');
    memory.append('user', 'alpha item 10');
    memory.append('talk', 'reply 11');

    // 1. semanticSearch=false must make 0 embed calls
    const lexOnly = await rankedSearchPageAsync(memory, 'alpha', { before: 6 });
    assert.equal(embedCalls, 0, 'remote embedder must not be called while semanticSearch is off');
    assert.doesNotMatch(lexOnly, /SECRET_CURRENT_TURN/, 'before=6 must not leak msg 6 as a hit or next neighbor');
    assert.doesNotMatch(lexOnly, /next 6 /, 'neighborLine must respect before=6 cap');

    // 2. Out-of-range before > root.length must not crash
    const outOfRange = rankedSearchPage(memory, 'alpha', { before: 100 });
    assert.match(outOfRange, /alpha item/);

    // 3. searchTool with defaultBefore excludes the current turn in both ranked and exact modes, and exact honors role/limit/offset
    const tool = searchTool(() => memory, () => 6);
    const toolRanked = await tool.execute('t1', { text: 'SECRET_CURRENT_TURN alpha' });
    const toolHitBody = toolRanked.content[0].text.split('\n').slice(1).join('\n');
    assert.doesNotMatch(toolHitBody, /SECRET_CURRENT_TURN/, 'current-turn message must not appear in hits or neighbors');
    assert.doesNotMatch(toolHitBody, /^6\b/m, 'message id 6 must be excluded by defaultBefore');
    const toolExact = await tool.execute('t2', { text: 'alpha', mode: 'exact', role: 'user', limit: 1, offset: 1 });
    assert.match(toolExact.content[0].text, /3 older messages contain "alpha"/);
    assert.match(toolExact.content[0].text, /^2 · .*user: alpha item 2/m);
    assert.doesNotMatch(toolExact.content[0].text, /alpha item 4/, 'offset=1 skips newest user match (id 4)');

    // 4. Enable semanticSearch live and fire 3 concurrent searches -> strictly contiguous, deduplicated window starts
    semanticOn = true;
    await Promise.all([
      rankedSearchPageAsync(memory, 'watch a movie tonight'),
      rankedSearchPageAsync(memory, 'watch a movie tonight'),
      rankedSearchPageAsync(memory, 'watch a movie tonight'),
    ]);
    assert.ok(embedCalls > 0, 'embedder runs once semanticSearch is enabled');
    assert.ok(savedCache, 'vector cache saved');
    assert.deepEqual(savedCache!.starts, [0, 4], 'concurrent searches must persist strictly deduplicated contiguous window starts');
  } finally {
    await memory.close();
    removeDir(dir);
  }
});

test('compactor enforces quota pacing after priming gate and honors 60s retry-after headers; contextFreeMerges updates live', async () => {
  const now = 1_000_000;
  assert.equal(parseQuotaPaceUntil({ 'Retry-After': '60' }, now), now + 60_000);

  const dispatches: number[] = [];
  let callNum = 0;
  const comp = createCompressor({
    model: () => ({
      model: fakeModel(),
      stream: (_model, _context: Context, options?: SimpleStreamOptions) => {
        const myCall = ++callNum;
        dispatches.push(Date.now());
        const stream = createAssistantMessageEventStream();
        if (myCall === 1) {
          options?.onResponse?.({ headers: { 'retry-after': '0.18' } } as never, fakeModel());
        }
        const message: AssistantMessage = {
          role: 'assistant',
          content: [{ type: 'text', text: `user: summary ${myCall}` }],
          api: 'anthropic-messages',
          provider: 'anthropic',
          model: 'fake-haiku',
          timestamp: Date.now(),
          stopReason: 'stop',
          usage: emptyUsage(),
        };
        setTimeout(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); }, 10);
        return stream;
      },
    }),
    retryable: () => false,
  });

  const sharedCtx = '<chat>\n0+1|a\n1+1|b\n2+1|c\n3+1|d\n</chat>';
  const input = (i: number) => ({ context: sharedCtx, source: `user: ${'long '.repeat(120)}${i}`, part: { l: 0, i }, images: [] });
  await Promise.all([
    comp(input(1), new AbortController().signal),
    comp(input(2), new AbortController().signal),
    comp(input(3), new AbortController().signal),
  ]);
  assert.equal(dispatches.length, 3);
  assert.ok(dispatches[1] - dispatches[0] >= 140, `second waiter must respect retry-after (gap=${dispatches[1] - dispatches[0]}ms)`);
  assert.ok(dispatches[2] - dispatches[0] >= 140, `third waiter must respect retry-after (gap=${dispatches[2] - dispatches[0]}ms)`);

  // Verify contextFreeMerges getter applies live to subsequent merges
  const dir = mkdtempSync(join(tmpdir(), 'oc-live-cfm-'));
  let cf = false;
  const mergeContexts: string[] = [];
  const memory = new Memory(dir, async (inp) => {
    if (inp.part.l > 0) mergeContexts.push(inp.context);
    return `s(l${inp.part.l},i${inp.part.i}) ${'z'.repeat(300)}`;
  }, () => {}, 4000, 1, 10_000, { arity: 2, contextFreeMerges: () => cf });
  try {
    memory.append('user', 'a'.repeat(600));
    memory.append('user', 'b'.repeat(600));
    await memory.settle(undefined, 'tree');
    cf = true;
    memory.append('user', 'c'.repeat(600));
    memory.append('user', 'd'.repeat(600));
    await memory.settle(undefined, 'tree');
    assert.ok(mergeContexts[0].startsWith('<chat>'), 'first merge ran with contextFreeMerges=false');
    assert.equal(mergeContexts[1], '', 'second merge picked up contextFreeMerges=true live');
  } finally {
    await memory.close();
    removeDir(dir);
  }
});
