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

  // 20 lines + `<chat>\n` = 21 newlines -> floor(21 / 8) = 2 immutable prefix chunks (each user_input + model_output) + 1 tail step.
  const sharedBlocks = Math.floor(21 / GEMINI_BLOCK_LINES);
  assert.ok(sharedBlocks >= 2);
  assert.equal(turn1.input.length, sharedBlocks * 2 + 1);
  assert.equal(turn1.input[1]?.type, 'model_output');
  assert.deepEqual(turn2.input.slice(0, sharedBlocks * 2), turn1.input.slice(0, sharedBlocks * 2),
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

  const sharedBlocks = Math.floor(19 / GEMINI_BLOCK_LINES);
  assert.equal(req1.contents[1]?.role, 'model');
  assert.deepEqual(req2.contents.slice(0, sharedBlocks * 2), req1.contents.slice(0, sharedBlocks * 2));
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
