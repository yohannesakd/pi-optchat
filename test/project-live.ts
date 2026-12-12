// One uninterrupted live subscription session. Use a new directory for every attempt.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Type } from 'typebox';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { getOpenAICodexWebSocketDebugStats } from '@earendil-works/pi-ai/api/openai-codex-responses';
import { createAgentSession, DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { createCodexProfile, provider, compactor } from '../examples/codex-profile.ts';
import { profilePath, loadConfig, saveConfig } from '../src/profiles.ts';
import { record } from '../src/core/cache.ts';
import { textContent } from '../src/transcript.ts';
import optchat from '../src/index.ts';
import { feature, grade, moduleFile, sprint, type Rule } from './project-work.ts';

assert.ok(process.argv[2], 'Supply a new output directory');
const home = process.env.OPTCHAT_HOME = resolve(process.argv[2]);
mkdirSync(home, { mode: 0o700 });
const log = (name: string, value: unknown) => appendFileSync(join(home, name + '.jsonl'), JSON.stringify(value) + '\n');
const runtime = await ModelRuntime.create({ modelsPath: 'examples/codex.json', modelsStorePath: join(home, 'models-store.json') });
const model = runtime.getModel(provider, compactor.model);
assert.ok(model && runtime.isUsingOAuth(provider));
assert.equal(model.api, 'openai-codex-responses');
for (const level of ['high', 'off'] as const) assert.ok(getSupportedThinkingLevels(model).includes(level));
createCodexProfile('projects');
const dir = profilePath('projects');
const main = { ...compactor, thinking: 'high' } as const;
saveConfig(dir, { ...loadConfig(dir), main, subagent: main, compactor: { ...compactor, thinking: 'off' } });
const workload = Array.from({ length: 250 }, (_, n) => sprint(n)).flat();
assert.equal(workload.length, 5000);
const started = Date.now();
writeFileSync(join(home, 'plan.json'), JSON.stringify({ started, config: loadConfig(dir), workload }));
let turn = 0, retries = 0, requests = 0, shared = 0, bytes = 0, cacheKey: string | undefined;
let previous = Buffer.alloc(0);
const modules = new Map<number, ReturnType<typeof moduleFile>>();
function active() {
  const key = 2 * index() + Number(!!task().port);
  let file = modules.get(key);
  if (!file) {
    file = moduleFile(home, index(), !!task().port);
    modules.set(key, file);
  }
  return file;
}
let channels = new Set<string>();
let calls: string[] = [];
const task = () => workload[turn - 1];
const index = () => Math.floor((turn - 1) / 20);
function contains(text: string) {
  const target = task().track ?? task().answer;
  if (!target) return false;
  return new RegExp('(?<![a-zA-Z0-9_])' + target + '(?![a-zA-Z0-9_])').test(text);
}
const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', transport: 'auto' });
const tools = ['inspect_module', 'ci_report', 'edit_rule', 'module_tests', 'search', 'zoom'];
const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });
const loader = new DefaultResourceLoader({ cwd: home, agentDir: getAgentDir(), settingsManager,
  noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat, pi => {
    pi.registerTool({ name: 'inspect_module', label: 'Read active module', description: 'Read the active JavaScript file. Only the current file is mounted.',
      parameters: Type.Object({}), async execute() { return result(active().read()); } });
    pi.registerTool({ name: 'ci_report', label: 'CI', description: 'Fetch the original integration run for the current site only.',
      parameters: Type.Object({}), async execute() { return result(feature(index()).report); } });
    pi.registerTool({ name: 'edit_rule', label: 'Edit active module',
      description: 'Write the active JS function. Trigger above limit, also at equality if inclusive. missing controls null. Return event if triggered, else null.',
      parameters: Type.Object({ limit: Type.Integer(), inclusive: Type.Boolean(), missing: Type.Boolean(), event: Type.String() }),
      async execute(_id, args) {
        active().edit(args);
        return result(active().read());
      } });
    pi.registerTool({ name: 'module_tests', label: 'Run tests', description: 'Execute the saved function at zero, near its current limit, and with missing input.',
      parameters: Type.Object({}), async execute() {
        const edit = active().current();
        if (!edit) return result('No edit applied to the active stub.');
        return result(JSON.stringify(await active().run(edit)));
      } });
    pi.on('context_with_system', ({ messages }) => {
      if (!turn || requests) return;
      const body = messages.filter(m => m.role !== 'system' && 'content' in m)
        .map(m => 'content' in m ? textContent(m.content) : '').join('\n');
      const end = body.indexOf('</chat>');
      const tail = body.slice(end + 7);
      const latest = messages.findLast(m => m.role === 'user');
      const user = latest?.role === 'user' ? textContent(latest.content) : '';
      const marker = '[Historical search excerpt,';
      const last = user.includes(marker) ? tail.lastIndexOf(marker) : -1;
      const evidence = last < 0 ? '' : tail.slice(last).split('\n\n')[0];
      if (end < 0) return;
      if (contains(body.slice(0, end))) channels.add('view');
      if (contains(tail.slice(0, last < 0 ? undefined : last))) channels.add('conversation');
      if (contains(evidence)) channels.add('excerpt');
    });
    pi.on('before_provider_request', ({ payload }) => {
      if (!record(payload) || !Array.isArray(payload.input)) return;
      const update = payload.input.findLast(x => x.type === 'configuration_update');
      const effort = update?.reasoning?.effort ?? (record(payload.reasoning) ? payload.reasoning.effort : undefined);
      cacheKey = typeof payload.prompt_cache_key === 'string' ? payload.prompt_cache_key : undefined;
      const data = Buffer.from(JSON.stringify([payload.tools, payload.instructions, payload.input]));
      shared = 0;
      while (shared < previous.length && shared < data.length && previous[shared] === data[shared]) shared++;
      bytes = data.length;
      log('requests', { turn, request: ++requests, shared, bytes, priorBytes: previous.length, effort, model: payload.model });
      previous = data;
    });
  }] });
await loader.reload();
const manager = SessionManager.inMemory();
manager.appendCustomEntry('optchat.profile', { name: 'projects' });
const { session } = await createAgentSession({ cwd: home, modelRuntime: runtime, model, thinkingLevel: 'high',
  resourceLoader: loader, settingsManager, sessionManager: manager, tools });
session.subscribe(event => {
  if (event.type === 'auto_retry_start') retries++;
  if (event.type === 'tool_execution_start') {
    calls.push(event.toolName);
    log('tools', { turn, name: event.toolName, args: event.args });
  }
  if (event.type === 'tool_execution_end') {
    const text = textContent(event.result?.content);
    if (['search', 'zoom'].includes(event.toolName) && contains(text)) channels.add(event.toolName);
    log('tools', { turn, name: event.toolName, text, error: event.isError });
  }
});
const errors: string[] = [];
try {
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  assert.equal(session.thinkingLevel, 'high');
  session.setActiveToolsByName(tools);
  assert.deepEqual(session.getActiveToolNames().sort(), [...tools].sort());
  for (turn = 1; turn <= workload.length; turn++) {
    const row = task(), start = Date.now();
    const file = active();
    retries = requests = 0;
    calls = [];
    channels = new Set();
    log('events', { turn, start });
    await session.prompt(row.prompt, { expandPromptTemplates: false });
    const last = session.messages.at(-1);
    assert.ok(last?.role === 'assistant' && last.stopReason === 'stop', 'Incomplete reply on turn ' + turn);
    assert.equal(last.model, model.id);
    assert.equal(session.thinkingLevel, 'high');
    assert.deepEqual(errors, []);
    const reply = session.getLastAssistantText()?.trim();
    assert.ok(reply);
    const edit = file.current();
    const checks = row.rule && grade(row.rule, await file.run(row.rule));
    const exact = row.rule && Object.entries(row.rule).every(([k, v]) => edit?.[k as keyof Rule] === v);
    const correct = checks ? exact && checks.every(Boolean) && calls.includes('edit_rule') : row.answer ? row.answer === reply : undefined;
    log('turns', { turn, ms: Date.now() - start, ...row, reply, calls, retries, requests, channels: [...channels],
      checks, exact, correct, actual: row.rule ? edit : undefined });
    if (turn % 20 === 0) {
      const stats = getOpenAICodexWebSocketDebugStats(cacheKey ?? manager.getSessionId());
      log('transport', { turn, elapsed: Date.now() - started, delta: stats?.deltaRequests, full: stats?.fullContextRequests,
        failures: stats?.websocketFailures, fallbacks: stats?.sseFallbacks, rss: process.memoryUsage().rss });
    }
  }
} catch (error) {
  log('events', { turn, failure: true, reason: error instanceof Error ? error.message.slice(0, 180) : 'unknown' });
  throw error;
} finally {
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  session.dispose();
}
log('events', { completed: workload.length, elapsed: Date.now() - started });
