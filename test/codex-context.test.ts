import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, UserMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import { CodexContext } from '../src/codex-context.ts';
import { buildContext } from '../src/transcript.ts';
import { VIEW } from '../src/core/memory.ts';
import { emptyUsage } from '../src/usage.ts';

const position = { memory: {}, count: 4, leaf: 'end', session: 'one', settings: 'codex' };
const question: UserMessage = { role: 'user', content: 'read\nthis', timestamp: 1 };
const answer: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'done' }], timestamp: 2,
  stopReason: 'stop', api: 'openai-codex-responses', provider: 'fixture', model: 'fixture', usage: emptyUsage() };
const call: AssistantMessage = { ...answer, stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'a', name: 'read', arguments: {} }] };
const result: ToolResultMessage = { role: 'toolResult', toolName: 'read', toolCallId: 'a', details: undefined,
  content: [{ type: 'text', text: 'report' }], isError: false, timestamp: 3 };
const run = [question, call, result];
const next = [{ ...question, content: 'why?\nExplain.' }];
const fresh = buildContext([], next, 'fresh', 'new system');

function completed(messages: AgentMessage[] = run, final: AgentMessage = answer) {
  const cache = new CodexContext();
  cache.start(position);
  cache.request(buildContext([], messages, 'old', 'system'), messages, '', 1000);
  cache.finish(position, [...messages, final]);
  return cache;
}

test('Codex keeps paired tools, current instructions and multiline input once, including on retry', () => {
  const cache = completed();
  cache.start(position);
  const sent = cache.request(fresh, next, 'citation', 1000);
  assert.deepEqual(sent, [fresh[0], ...buildContext([], run, 'old', 'system').slice(1), answer,
    ...buildContext([], next, 'citation', 'new system').slice(1)]);
  assert.deepEqual(cache.request(fresh, next, 'citation', 1000), sent);
  cache.reset(); // mid-turn refresh
  assert.deepEqual(cache.request(fresh, next, '', 1000), fresh);
});

test('a different branch, session, profile, model or memory length consumes the snapshot', () => {
  for (const change of [{ leaf: 'branch' }, { leaf: null }, { session: 'two' }, { memory: {} }, { settings: 'other' }, { count: 5 }]) {
    const cache = completed();
    cache.start({ ...position, ...change });
    assert.deepEqual(cache.request(fresh, next, '', 1000), fresh);
    cache.start(position);
    assert.deepEqual(cache.request(fresh, next, '', 1000), fresh);
  }
});

test('Codex falls back on images, steering, incomplete pairs, failed tools, interrupted replies and overflow', () => {
  const image = { type: 'image' as const, data: 'data', mimeType: 'image/png' };
  const invalid: AgentMessage[][] = [[{ ...question, content: [image] }], [question, question], [question, call],
    [question, result], [question, call, { ...result, isError: true }], [question, call, { ...result, content: [image] }],
    [question, call, { ...result, toolCallId: 'b' }]];
  for (const messages of invalid) {
    const cache = completed();
    cache.start(position);
    const canonical = buildContext([], messages, 'fresh', 'system');
    assert.deepEqual(cache.request(canonical, messages, '', 1000), canonical);
  }
  for (const cache of [...invalid.map(messages => completed(messages)), completed(run, { ...answer, stopReason: 'aborted' }),
    completed(run, { ...answer, stopReason: 'error' }), completed([{ ...question, content: 'x'.repeat(VIEW) }])]) {
    cache.start(position);
    assert.deepEqual(cache.request(fresh, next, '', 0), fresh);
  }
  const oversized = completed();
  oversized.start(position, false);
  assert.deepEqual(oversized.request(fresh, next, '', 1000), fresh);
  const interrupted = completed();
  interrupted.start(position);
  interrupted.request(fresh, next, '', 1000);
  interrupted.start(position);
  assert.deepEqual(interrupted.request(fresh, next, '', 1000), fresh);
});

test('restart accepts only the completed branch with unchanged logs, instructions and tools', t => {
  const directory = mkdtempSync(join(tmpdir(), 'prefix-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'cache.json');
  mkdirSync(join(directory, 'main'));
  const disk = { directory, file, allowance: 1000 };
  const tools = ['zoom', 'date'].map(name => ({ name, description: name, parameters: {} }));
  const head = { role: 'system' as const, content: 'system', toolsAdded: tools, timestamp: 1 };
  const cache = new CodexContext();
  cache.start({ ...position, disk });
  const first = cache.request(buildContext([head], run, 'old', 'system'), [head, ...run], '', 1000);
  const digest = cache.finish({ ...position, disk }, [head, ...run, answer]);
  assert.ok(digest);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

  const resume = (change = {}, system = head) => {
    const restored = new CodexContext();
    restored.start({ ...position, memory: {}, disk: { ...disk, digest }, ...change });
    return restored.request(buildContext([system], next, 'fresh', 'system'), next, '', 1000);
  };
  const resumed = resume({}, { ...head, timestamp: 2, toolsAdded: [...tools].reverse() });
  // Local tool details are undefined and disappear on the wire.
  assert.equal(JSON.stringify(resumed.slice(1, first.length)), JSON.stringify(first.slice(1)));
  assert.deepEqual(resumed[0], { ...head, timestamp: 2, toolsAdded: [...tools].reverse() });
  assert.deepEqual(resumed.at(-2), answer);
  assert.deepEqual(resumed.at(-1), next[0]);
  const rebuilt = (messages: AgentMessage[]) => assert.deepEqual(messages.slice(1), fresh.slice(1));
  for (const change of [{ session: 'other' }, { leaf: 'other' }, { count: 5 }, { settings: 'other' }, { disk }])
    rebuilt(resume(change));
  rebuilt(resume({}, { ...head, content: 'new instructions' }));
  rebuilt(resume({}, { ...head, toolsAdded: [{ ...tools[0], description: 'changed' }, tools[1]] }));
  const log = join(directory, 'main', 'today.jsonl');
  writeFileSync(log, 'edited');
  rebuilt(resume());
  rmSync(log);
  writeFileSync(file, '{"body":[{"role":"user","content":"unexpected"}]}');
  rebuilt(resume());
  rmSync(file);
  rebuilt(resume());
});
