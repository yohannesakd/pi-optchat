import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Memory } from '../src/memory.ts';
import { SEARCH_PAGE, searchPage, searchTool } from '../src/core/tools.ts';
import { removeDir } from './support.ts';

test('search finds original messages newest first, pages backwards, and never returns summaries or copies of memory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-search-'));
  // Every summary the compactor writes mentions a trip no message talks about.
  const memory = new Memory(dir, async () => 'user: planned the Lisbon trip', () => {});
  try {
    memory.append('user', `${'filler '.repeat(100)}then the Banner moved, then the\nfinal line`);
    for (let i = 1; i <= 24; i++) memory.append(i % 2 ? 'user' : 'talk', `note ${i} about the banner`);
    memory.append('tool', 'zoom {"id":3,"n":1}');
    memory.append('echo', 'zoom: 3+1|user: note 3 about the banner');
    memory.append('tool', 'search {"text":"banner"}');
    await memory.settle(undefined, 'tree');
    assert.ok([...memory.tree.values()].some(s => memory.summary(s)?.includes('Lisbon')));
    assert.equal(searchPage(memory, 'lisbon'), 'No messages contain "lisbon".', 'summaries are not searched');

    const first = searchPage(memory, 'BANNER').split('\n');
    assert.equal(first[0], '25 messages contain "BANNER", newest first:');
    assert.deepEqual(first.slice(1, -1).map(line => Number(line.split(' ')[0])), Array.from({ length: SEARCH_PAGE }, (_, k) => 24 - k));
    assert.match(first[1], /^24 · \w{3} \w{3} \d\d \d{4} \d\d:\d\d · talk: note 24 about the banner$/);
    assert.equal(first.at(-1), 'Older matches: search again with before: 5.');

    const rest = searchPage(memory, 'banner', 5).split('\n');
    assert.equal(rest[0], '5 older messages contain "banner", newest first:');
    assert.deepEqual(rest.slice(1).map(line => Number(line.split(' ')[0])), [4, 3, 2, 1, 0]);
    assert.match(rest[5], /^0 · .* · user: …[a-z ]{40,} then the Banner moved, then the final line$/, 'a long message is cut around its match');
    assert.equal(searchPage(memory, 'banner', 0), 'No older messages contain "banner".');
    assert.match(searchPage(memory, 'the\nfinal line', 1), /\n0 · .* · user: …[\w ,]+ the final line$/, 'a match across lines is shown, flattened');
  } finally { await memory.close(); removeDir(dir); }
});

test('a search hit names the view line that holds it, so the agent can zoom from there; a hit that is its own line does not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-search-line-'));
  // Allow for labels and framing while keeping the four oldest messages folded into one line.
  const memory = new Memory(dir, async () => 's'.repeat(300), () => {}, 1560);
  try {
    // Each message is summarized before the next, as each turn waits for summaries, so the batch finds its parents built.
    for (let i = 0; i < 8; i++) { memory.append('user', `${i} banner ${'.'.repeat(600)}`); await memory.settle(undefined, 'tree'); }
    assert.match(memory.render(), /^0\+4\|/m);
    const ids = searchPage(memory, 'banner').split('\n').slice(1).map(line => line.split(' · ')[0]);
    assert.deepEqual(ids, ['7', '6', '5', '4', '3 (in 0+4)', '2 (in 0+4)', '1 (in 0+4)', '0 (in 0+4)']);
  } finally { await memory.close(); removeDir(dir); }
});

test('ranked search distinguishes numbered items from the same numbers in other fields', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-numbered-'));
  const memory = new Memory(dir, async () => 'summary');
  try {
    for (let i = 0; i < 32; i++) memory.append('user', `Ticket ${i} in queue ${31-i}. Release label red. Batch ${31-i}.`);
    for (let id = 0; id < 32; id++) {
      const first = memory.retrieval.search(`ticket ${id} release label`)[0];
      assert.equal(first.entry.i, id);
    }
    for (let i = 0; i < 32; i++) memory.append('user', `Migration ${i} for shard ${31-i}. Release reference abc. Processed ${31-i} rows.`);
    for (let id = 0; id < 32; id++) {
      const first = memory.retrieval.search(`migration ${id} release reference`)[0];
      assert.equal(first.entry.i, 32 + id);
    }
  } finally { await memory.close(); removeDir(dir); }
});

test('verified originals stay stable across appends and never mark summaries or flattened lines as verbatim', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-original-'));
  const memory = new Memory(dir, async () => 'user: short guess');
  try {
    memory.append('user', 'actual answer');
    memory.append('user', 'a\nb');
    memory.append('user', 'long '.repeat(200));
    await memory.settle(undefined, 'tree');
    const before = memory.renderCodex();
    assert.match(before, /0\+1=user: actual answer\n1\+1\|user: a b\n2\+1\|user: short guess/);
    memory.append('talk', 'later');
    await memory.settle(undefined, 'tree');
    assert.ok(memory.renderCodex().startsWith(before.split('</chat>')[0]));
    assert.match(memory.render(), /0\+1\|user: actual answer/);
  } finally { await memory.close(); removeDir(dir); }
});

test('excerpt mode returns focused original evidence without neighbors and respects the turn cutoff', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-excerpts-'));
  const memory = new Memory(dir, async () => 'echo: inaccurate');
  try {
    memory.append('talk', 'unrelated previous');
    memory.append('echo', 'x'.repeat(800) + ' deploy_marker = 731 ' + 'y'.repeat(800));
    memory.append('user', 'deploy_marker = 999');
    await memory.settle(undefined, 'tree');
    const tool = searchTool(() => memory, () => 2);
    const page = await tool.execute('id', { text: 'deploy_marker', mode: 'excerpt', before: 3 });
    assert.match(page.content[0].text, /…x+ deploy_marker = 731 y+…/);
    assert.doesNotMatch(page.content[0].text, /999|unrelated|inaccurate/);
  } finally { await memory.close(); removeDir(dir); }
});

test('Codex holds an append-only prefix over a fold only while spare space remains', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-prefix-'));
  const memory = new Memory(dir, async () => 'user: merged', () => {}, 800);
  try {
    const append = async (label: string) => {
      memory.append('user', label + 'x'.repeat(300));
      await memory.settle(undefined, 'tree');
    };
    await append('one');
    await append('two');
    const before = memory.renderCodex();
    await append('three');
    assert.match(memory.render(), /0\+2\|user: merged/);
    const held = memory.renderCodex(400);
    assert.ok(held.startsWith(before.slice(0, -'</chat>'.length)));
    assert.match(held, /2\+1=user: three/);
    const released = memory.renderCodex();
    assert.match(released, /0\+2\|user: merged/);
    assert.ok(Buffer.byteLength(released) <= memory.budget);
    assert.match(memory.zoom(0, 1), /one/);
    assert.match(memory.zoom(2, 1), /three/);
  } finally { await memory.close(); removeDir(dir); }
});

test('a folded view can surface a different measurement from the one in its summary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-passage-'));
  const memory = new Memory(dir, async () => 'echo: initial sample 940 bytes', () => {}, 800);
  try {
    memory.append('echo', 'Initial sample 940 bytes. ' + 'x'.repeat(375));
    memory.append('talk', 'After processing, the final sample measured 357 bytes. ' + 'y'.repeat(350));
    await memory.settle(undefined, 'tree');
    const view = memory.renderCodex();
    assert.match(view, /0\+2\|echo: initial sample 940 bytes/);
    const question = 'How many bytes did the final sample measure after processing?';
    assert.match(memory.retrieval.questionPassage(view, question), /357 bytes/);
    for (const prompt of ['Run the tests', 'What is it?', 'Inspect /search?sample=940', 'sample ? a : b'])
      assert.equal(memory.retrieval.questionPassage(view, prompt), '');
    assert.equal(memory.retrieval.questionPassage('<chat>\n0+1=user: sample\n</chat>', question), '');
    memory.append('user', 'My final sample measurement was corrected to 18 bytes.');
    await memory.settle(undefined, 'tree');
    assert.doesNotMatch(memory.retrieval.questionPassage(memory.renderCodex(), 'What was my corrected measurement?'), /18 bytes/);
    assert.equal(memory.root.length, 3);
  } finally { await memory.close(); removeDir(dir); }
});

test('question lookup keeps supporting evidence when past questions share the requested answer format', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-evidence-'));
  const memory = new Memory(dir, async () => 'talk: release', () => {}, 800);
  try {
    memory.append('talk', 'The complete offline suite passed 742 checks.');
    memory.append('talk', 'The release fix passed the complete offline suite after the regression.');
    memory.append('user', 'How many minutes did the release take? Give digits only.');
    for (let i = 0; i < 6; i++) memory.append('echo', 'x'.repeat(250));
    await memory.settle(undefined, 'tree');
    const view = memory.renderCodex();
    const question = 'How many offline checks passed after the release fix?';
    const result = memory.retrieval.questionPassage(view, question);
    assert.match(result, /release fix/);
    assert.match(result, /742 checks/);
    assert.equal(memory.retrieval.questionPassage(view, question + ' Give digits only.'), result);
  } finally { await memory.close(); removeDir(dir); }
});

test('report queries recover the original tool output despite later questions and respect scope', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-report-'));
  const memory = new Memory(dir, async () => 'talk: summary');
  try {
    memory.append('user', 'Project panel8 reviewer was Maria.');
    memory.append('echo', 'build_report: panel8 Trace ID XYZ');
    memory.append('user', 'Correction for panel8. Reviewer John takes over.');
    memory.append('echo', 'build_report: panel80 Trace ID ABC');
    const question = 'Which trace ID did the panel8 build return?';
    for (let i = 0; i < 12; i++) memory.append('user', question);
    const folded = '<chat>\n0+16|summary\n</chat>';
    assert.match(memory.retrieval.questionPassage(folded, question), /XYZ/);
    assert.match(memory.retrieval.questionPassage(folded, 'Who was the original reviewer of panel8?'), /Maria/);
    assert.match(memory.retrieval.questionPassage(folded, 'Who took over after the correction for panel8?'), /John/);
    assert.equal(memory.retrieval.search(question)[0].entry.i, 1);
    assert.equal(memory.retrieval.search(question, { role: 'user' })[0].entry.kind, 'user');
    assert.equal(memory.retrieval.search(question, { before: 1 })[0].entry.i, 0);
  } finally { await memory.close(); removeDir(dir); }
});

test('repeated correction questions and incidental report mentions leave room for answers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-correction-'));
  const memory = new Memory(dir, async () => 'talk: summary');
  try {
    const question = 'Who took over after the correction for panel8?';
    memory.append('user', 'Correction for panel8. Reviewer John takes over.');
    for (let i = 0; i < 12; i++) memory.append('user', question);
    memory.append('talk', 'The calendar build report said tablet failed.');
    memory.append('echo', 'build: calendar cancelled');
    const view = '<chat>\n0+15|summary\n</chat>';
    assert.match(memory.retrieval.questionPassage(view, question), /John/);
    assert.match(memory.retrieval.questionPassage(view, 'What did the build report say about calendar?'), /tablet failed/);
  } finally { await memory.close(); removeDir(dir); }
});
