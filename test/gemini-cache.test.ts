import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cacheGeminiPayload, cachePayloadFor, GEMINI_BLOCK_LINES } from '../src/core/cache.ts';
import { Memory } from '../src/memory.ts';
import { removeDir } from './support.ts';

function makeView(lines: number) {
  const body = Array.from({ length: lines }, (_, i) => `${i}+1|talk: Summary line ${i} with stable tokens.`);
  return `<chat>\n${body.join('\n')}\n</chat>`;
}

test('cacheGeminiPayload emits a stable leading <chat> anchor from Turn 1 across empty, short, and multi-chunk views', () => {
  const turn1 = {
    model: 'gemini-4-hydrogen',
    contents: [{ role: 'user', parts: [{ text: '<chat>\n</chat>' }, { text: '\n\nPrompt 1' }] }],
  };
  const turn2 = {
    model: 'gemini-4-hydrogen',
    contents: [{ role: 'user', parts: [{ text: makeView(4) }, { text: '\n\nPrompt 2' }] }],
  };
  const turn3 = {
    model: 'gemini-4-hydrogen',
    contents: [{ role: 'user', parts: [{ text: makeView(10) }, { text: '\n\nPrompt 3' }] }],
  };
  const turn4 = {
    model: 'gemini-4-hydrogen',
    contents: [{ role: 'user', parts: [{ text: makeView(18) }, { text: '\n\nPrompt 4' }] }],
  };

  for (const req of [turn1, turn2, turn3, turn4]) cacheGeminiPayload(req);

  assert.equal(turn1.contents.length, 3);
  assert.deepEqual(turn1.contents.slice(0, 2), [
    { role: 'user', parts: [{ text: '<chat>\n' }] },
    { role: 'model', parts: [{ text: ' ' }] },
  ]);
  // Turns 1, 2 (< 8 lines), 3 (10 lines), and 4 (18 lines) all share the exact leading anchor so systemInstruction+tools stay cached.
  assert.deepEqual(turn2.contents.slice(0, 2), turn1.contents.slice(0, 2));
  assert.deepEqual(turn3.contents.slice(0, 2), turn1.contents.slice(0, 2));
  assert.deepEqual(turn4.contents.slice(0, 4), turn3.contents.slice(0, 4));
  assert.equal(turn1.contents.at(-1)!.parts[0].text, '</chat>');

  // Idempotent on empty, short, and multi-chunk payloads.
  for (const req of [turn1, turn2, turn3]) {
    const snap = structuredClone(req);
    cacheGeminiPayload(req);
    assert.deepEqual(req, snap);
  }
});

test('cacheGeminiPayload splits google-interactions views into immutable leading user_input steps across turns', () => {
  const turn1 = {
    model: 'gemini-4-neon',
    store: false,
    input: [
      { type: 'user_input', content: [{ type: 'text', text: makeView(20) }, { type: 'text', text: '\n\nFirst prompt' }] },
    ],
  };
  const turn2 = {
    model: 'gemini-4-neon',
    store: false,
    input: [
      { type: 'user_input', content: [{ type: 'text', text: makeView(23) }, { type: 'text', text: '\n\nRotated previous exchange prompt' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'Previous answer' }] },
      { type: 'user_input', content: [{ type: 'text', text: 'Second prompt' }] },
    ],
  };

  cacheGeminiPayload(turn1);
  cacheGeminiPayload(turn2);

  // Leading `<chat>\n` anchor (1 pair) + floor(20 / 8) = 2 immutable body chunks (2 pairs) + 1 tail step = 7 steps.
  const sharedPairs = 1 + Math.floor(20 / GEMINI_BLOCK_LINES);
  assert.ok(sharedPairs >= 3);
  assert.equal(turn1.input.length, sharedPairs * 2 + 1);
  assert.equal(turn1.input[1]?.type, 'model_output');
  assert.deepEqual(turn2.input.slice(0, sharedPairs * 2), turn1.input.slice(0, sharedPairs * 2),
    'immutable prefix steps must stay byte-for-byte identical across turns even when lines append and previous exchange rotates');
  assert.equal(turn2.input.at(-1)?.type, 'user_input');

  // Calling cacheGeminiPayload again must be idempotent (no empty blocks or re-splitting).
  const snapshot = structuredClone(turn1);
  cacheGeminiPayload(turn1);
  assert.deepEqual(turn1, snapshot);
});

test('cacheGeminiPayload splits google-generative-ai contents and preserves subagent task tail', () => {
  const view1 = `${makeView(18)}\n\nYour task:\nInspect build logs.`;
  const view2 = `${makeView(20)}\n\nYour task:\nCheck failing test.`;
  const req1 = { model: 'gemini-4-neon', contents: [{ role: 'user', parts: [{ text: view1 }] }] };
  const req2 = { model: 'gemini-4-neon', contents: [{ role: 'user', parts: [{ text: view2 }] }] };

  cachePayloadFor('google-generative-ai', req1);
  cachePayloadFor('google-vertex', req2);

  const sharedPairs = 1 + Math.floor(18 / GEMINI_BLOCK_LINES);
  assert.equal(req1.contents[1]?.role, 'model');
  assert.deepEqual(req2.contents.slice(0, sharedPairs * 2), req1.contents.slice(0, sharedPairs * 2));
  const lastParts = req1.contents.at(-1)!.parts;
  assert.equal(lastParts.length, 2);
  assert.ok(lastParts[0].text.endsWith('\n</chat>'));
  assert.equal(lastParts[1].text, '\n\nYour task:\nInspect build logs.');

  // Non-view plain Pi requests pass through untouched.
  const plain = { model: 'gemini-4-neon', contents: [{ role: 'user', parts: [{ text: 'hello world' }] }] };
  const before = structuredClone(plain);
  cachePayloadFor('google-generative-ai', plain);
  assert.deepEqual(plain, before);
});

test('Memory reuses existing summaries for long zoom(id, 1) and zoom(id, n) echoes without calling the compactor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-zoom-reuse-'));
  const calls: string[] = [];
  const memory = new Memory(dir, async input => {
    calls.push(`${input.part.l}:${input.part.i}`);
    return `summary(${input.part.l}:${input.part.i})`;
  }, () => {}, undefined, 1);
  try {
    const longBody = 'Alpha-101 mirror 2.4m at 18K. '.repeat(35); // > 512 bytes
    memory.append('user', longBody);
    memory.append('talk', longBody);
    await memory.settle(undefined, 'tree');
    assert.deepEqual(calls, ['0:0', '0:1']);
    assert.equal(memory.summary({ l: 1, i: 0 }), 'summary(0:0)\nsummary(0:1)');
    calls.length = 0;

    // 1. Long zoom(0, 1) echo -> reuses leaf 0:0 with 0 compactor calls.
    memory.append('tool', 'zoom {"id":0,"n":1}');
    memory.append('echo', `zoom: ${memory.zoom(0, 1)}`);
    await memory.settle(undefined, 'turn');
    assert.equal(memory.summary({ l: 0, i: 3 }), 'echo: zoom(0+1) -> summary(0:0)');
    assert.equal(calls.filter(c => c === '0:3').length, 0);

    // 2. Paged zoom(0, 1, 0, 600) echo -> includes page range, 0 compactor calls.
    memory.append('tool', 'zoom {"id":0,"n":1,"offset":0,"limit":600}');
    memory.append('echo', `zoom: ${memory.zoom(0, 1, 0, 600)}`);
    await memory.settle(undefined, 'turn');
    assert.match(memory.summary({ l: 0, i: 5 }) ?? '', /^echo: zoom\(0\+1, chars 0-600 of \d+\) -> summary\(0:0\)$/);
    assert.equal(calls.filter(c => c === '0:5').length, 0);

    // 3. Long zoom(0, 2) echo -> reuses parent 1:0 with 0 compactor calls.
    const twoLines = `0+1|${'a'.repeat(300)}\n1+1|${'b'.repeat(300)}`;
    memory.append('tool', 'zoom {"id":0,"n":2}');
    memory.append('echo', `zoom: ${twoLines}`);
    await memory.settle(undefined, 'turn');
    assert.equal(memory.summary({ l: 0, i: 7 }), 'echo: zoom(0+2) -> summary(0:0) summary(0:1)');
    assert.equal(calls.filter(c => c === '0:7').length, 0);

    // 4. Subagent transcript zoom("a1b2c3d4") -> NOT skipped; compactor still summarizes new findings.
    memory.append('tool', 'zoom {"id":"a1b2c3d4"}');
    memory.append('echo', `zoom: user|Inspect logs\ntalk|${'Finding details '.repeat(50)}`);
    await memory.settle(undefined, 'turn');
    assert.equal(memory.summary({ l: 0, i: 9 }), 'summary(0:9)');
    assert.ok(calls.includes('0:9'));
  } finally {
    await memory.close();
    removeDir(dir);
  }
});
