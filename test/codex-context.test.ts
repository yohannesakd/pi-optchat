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
