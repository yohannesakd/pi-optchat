// Live subscription benchmark. Only generated prompts and synthetic tool results enter the profile.
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Type } from 'typebox';
import { getOpenAICodexWebSocketDebugStats } from '@earendil-works/pi-ai/api/openai-codex-responses';
import { createAgentSession, DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { createCodexProfile, provider, model, compactor } from '../examples/codex-profile.ts';
import { profilePath, loadConfig, saveConfig } from '../src/profiles.ts';
import { readMemory } from '../src/memory.ts';
import { readUsage } from '../src/usage-record.ts';
import { record } from '../src/core/cache.ts';
import optchat from '../src/index.ts';
import { boundaries, workload as full, walkthrough } from './endurance-workload.ts';

const demo = process.argv.includes('--walkthrough');
const workload = demo ? walkthrough() : full;
const home = process.env.OPTCHAT_HOME = mkdtempSync(join(tmpdir(), 'optchat-endurance-'));
console.log('Benchmark directory', home);
const runtime = await ModelRuntime.create({ modelsPath: 'examples/codex.json', modelsStorePath: join(home, 'models-store.json') });
assert.ok(runtime.isUsingOAuth(provider), 'Log in to OpenAI Codex with Pi first.');
createCodexProfile('endurance');
const dir = profilePath('endurance'), config = loadConfig(dir);
assert.deepEqual(config.main, { provider, model, thinking: 'medium' });
assert.deepEqual(config.compactor, compactor);
assert.equal(config.treeArity, 8);
assert.ok(config.memorySearch && !config.semanticSearch && !config.codexFastCompaction && config.contextFreeMerges);
if (demo) {
  const luna = { ...compactor, thinking: 'off' } as const;
  config.main = config.compactor = config.subagent = luna;
  saveConfig(dir, config);
}
const main = runtime.getModel(provider, config.main.model);
assert.ok(main && runtime.getModel(provider, config.compactor.model));
const errors: string[] = [];
const misses: number[] = [];
let originals: string[] = [], start = 0, reportCount = 0;
const started = Date.now();
for (const end of demo ? [workload.length] : boundaries) {
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off' });
  let turn = start, retries = 0, changes = 0;
  let previous = Buffer.alloc(0), cacheKey: string | undefined;
  const calls: Record<string, number> = {};
  const loader = new DefaultResourceLoader({ cwd: home, agentDir: getAgentDir(), settingsManager,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat, pi => {
      pi.registerTool({ name: 'build_report', label: 'Build report', description: 'Read this turn’s UI test run. No historical access.',
        parameters: Type.Object({}), async execute() {
          const report = workload[turn - 1].report;
          return { content: [{ type: 'text', text: report ?? 'No new run.' }], details: {} };
        } });
      pi.on('before_provider_request', ({ payload }) => {
        if (!record(payload) || !Array.isArray(payload.input)) return;
        const key = typeof payload.prompt_cache_key === 'string' ? payload.prompt_cache_key : undefined;
        if (previous.length && key !== cacheKey) changes++;
        cacheKey = key;
        const current = Buffer.from(JSON.stringify([payload.tools, payload.instructions, payload.input]));
        let shared = 0;
        while (shared < previous.length && shared < current.length && previous[shared] === current[shared]) shared++;
        appendFileSync(join(home, 'prefix.jsonl'), JSON.stringify({ turn, shared, bytes: current.length, keyed: !!key }) + '\n');
        previous = current;
      });
    }] });
  await loader.reload();
  const manager = SessionManager.inMemory();
  manager.appendCustomEntry('optchat.profile', { name: 'endurance' });
  const { session } = await createAgentSession({ cwd: home, modelRuntime: runtime, model: main, thinkingLevel: config.main.thinking,
    resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom', 'search', 'build_report'] });
  session.subscribe(event => {
    if (demo && event.type === 'tool_execution_start') console.log('Tool', event.toolName, event.args);
    if (demo && event.type === 'tool_execution_end') console.log(event.isError ? 'Failed' : 'Result', event.result.content);
    if (event.type === 'auto_retry_start') retries++;
    if (event.type === 'tool_execution_start') calls[event.toolName] = (calls[event.toolName] ?? 0) + 1;
  });
  const probes = [];
  let transport;
  try {
    await session.bindExtensions({ onError: e => errors.push(e.error) });
    assert.equal(session.thinkingLevel, config.main.thinking);
    for (turn = start + 1; turn <= end; turn++) {
      const row = workload[turn - 1];
      if (demo) console.log('\nTurn', turn, row.prompt);
      const time = Date.now();
      await session.prompt(row.prompt, { expandPromptTemplates: false });
      const last = session.messages.at(-1);
      assert.ok(last?.role === 'assistant');
      assert.equal(last.stopReason, 'stop', last.errorMessage);
      const reply = session.getLastAssistantText()?.trim();
      assert.ok(reply);
      if (demo) console.log('Pi', reply, row.answer ? { source: row.source, expected: row.answer, correct: reply === row.answer } : '');
      if (row.answer) {
        const correct = reply === row.answer;
        if (!correct) misses.push(turn);
        probes.push({ turn, source: row.source, category: row.category, correct, expected: row.answer, reply });
      }
      appendFileSync(join(home, 'turns.jsonl'), JSON.stringify({ turn, prompt: row.prompt, expected: row.answer, source: row.source, reply, ms: Date.now() - time }) + '\n');
      if (turn % 10 === 0) console.log({ turn, calls, retries, misses, elapsed: Date.now() - started });
    }
    const stats = getOpenAICodexWebSocketDebugStats(cacheKey ?? manager.getSessionId());
    if (stats) transport = { requests: stats.requests, connectionsCreated: stats.connectionsCreated,
      connectionsReused: stats.connectionsReused, deltaRequests: stats.deltaRequests, fullContextRequests: stats.fullContextRequests,
      websocketFailures: stats.websocketFailures, sseFallbacks: stats.sseFallbacks };
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
  const memory = await readMemory(dir);
  const texts = memory.root.map(e => memory.text(e.i));
  assert.deepEqual(texts.slice(0, originals.length), originals);
  originals = texts;
  const messages = (kind: string) => memory.root.filter(e => e.kind === kind).map(e => texts[e.i]);
  const rows = workload.slice(0, end);
  assert.deepEqual(messages('user'), rows.map(t => t.prompt));
  const echoes = new Set(messages('echo'));
  reportCount = rows.filter(t => t.report && echoes.has('build_report: ' + t.report)).length;
  const { entries, warnings } = readUsage(dir);
  assert.deepEqual([...warnings, ...errors], []);
  assert.ok(entries.every(e => e.provider === provider && e.model === (e.role === 'main' ? main.id : config.compactor.model)));
  const summary = { start, end, calls, probes, retries, changes, transport, reportCount, records: texts.length,
    bytes: texts.reduce((n, t) => n + Buffer.byteLength(t), 0), viewBytes: memory.size, folded: memory.view.filter(p => p.l > 0).length,
    usageRows: entries.length, elapsed: Date.now() - started };
  writeFileSync(join(home, end + '.json'), JSON.stringify(summary, null, 2));
  console.log(summary);
  if (demo) console.log('API-equivalent USD', entries.reduce((sum, e) => sum + e.usage.cost.total, 0));
  start = end;
}
assert.equal(reportCount, workload.filter(t => t.report).length);
assert.deepEqual(misses, []);
