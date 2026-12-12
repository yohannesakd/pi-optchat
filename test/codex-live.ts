// Explicit opt-in. Exercises the Pi subscription and writes only synthetic memory to a temporary profile.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager, getAgentDir } from '@earendil-works/pi-coding-agent';
import { createCodexProfile, provider, model } from '../examples/codex-profile.ts';
import { createCompressor } from '../src/compactor.ts';
import optchat from '../src/index.ts';
import { readMemory, Memory } from '../src/memory.ts';
import { loadConfig, profilePath } from '../src/profiles.ts';
import { UsageLedger, type UsageEntry } from '../src/usage.ts';
import { readUsage } from '../src/usage-record.ts';

const home = process.env.OPTCHAT_HOME = mkdtempSync(join(tmpdir(), 'astra-'));
try {
  await benchmark();
} finally { rmSync(home, { recursive: true, force: true }); }

async function benchmark() {
  const runtime = await ModelRuntime.create({ modelsPath: 'examples/codex.json', modelsStorePath: join(home, 'models-store.json') });
  const astra = runtime.getModel(provider, model);
  assert.ok(astra && runtime.isUsingOAuth(provider), 'Log in to OpenAI Codex with Pi first.');
  const rate = astra.cost;
  createCodexProfile('bench');
  const dir = profilePath('bench'), config = loadConfig(dir);
  const ledger = new UsageLedger(dir);
  const errors: string[] = [];
  const memory = await Memory.open(dir, createCompressor(new ModelRegistry(runtime), () => config.compactor, {
    fast: () => config.codexFastCompaction, onUsage: m => ledger.compression(m, 'compactor', 'seed'),
  }), { arity: config.treeArity, jobs: config.jobs, contextFreeMerges: () => config.contextFreeMerges, warn: e => errors.push(e) });
  const records = Array.from({ length: 320 }, (_, i) =>
    `Migration ${i} for shard ${i % 23}. Release reference ${randomBytes(6).toString('hex')}. ` +
    Array.from({ length: 5 }, (_, j) => `Batch ${j} processed ${(i+1)*(j+3)} rows in ${i+j+2} ms with ${i%7} skipped duplicates.`).join(' '));
  try {
    for (const line of records) memory.append('user', line);
    await memory.settle(AbortSignal.timeout(300000), 'tree');
    assert.equal(errors.length, 0, errors.join('\n'));
    console.log('Seed', records.length, 'messages,', ledger.entries.length, 'summaries');
  } finally { await memory.close(); }
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: home, agentDir: getAgentDir(), settingsManager,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
  await loader.reload();
  const manager = SessionManager.inMemory();
  manager.appendCustomEntry('optchat.profile', { name: 'bench' });
  const { session } = await createAgentSession({ cwd: home, modelRuntime: runtime, model: astra, thinkingLevel: 'medium',
    resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom'] });
  const probes = Array.from({ length: 96 }, (_, i) => (i * 137 + 3) % records.length);
  let correct = 0;

  function report(label: string, rows: UsageEntry[]) {
    let input = 0, cached = 0, output = 0, usd = 0;
    for (const { usage: u, role } of rows) {
      input += u.input + u.cacheRead + u.cacheWrite;
      cached += u.cacheRead;
      output += u.output;
      // API equivalent at requested tiers. Subscription usage does not establish a billed price.
      usd += (rate.input * u.input + rate.cacheRead * u.cacheRead + rate.cacheWrite * u.cacheWrite + rate.output * u.output) * (role === 'compactor' ? 2 : 1) / 1e6;
    }
    console.log({ label, calls: rows.length, input, cached, output, percent: 100*cached/input, usd });
    return cached/input;
  }
  try {
    await session.bindExtensions({ onError: e => errors.push(e.error) });
    assert.equal(session.thinkingLevel, 'medium');
    for (const i of probes) {
      await session.prompt(`Give only the release reference for migration ${i}. Use zoom on message ${i} if needed.`);
      const last = session.messages.at(-1);
      assert.ok(last?.role === 'assistant');
      assert.equal(last.stopReason, 'stop', last.errorMessage);
      if (session.getLastAssistantText()?.trim() === records[i].split('reference ')[1].split('.')[0]) correct++;
      if (i === probes[39]) report('first 40 turns including seed', readUsage(dir).entries);
    }
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
  const { entries, warnings } = readUsage(dir);
  const main = entries.filter(e => e.role === 'main'), summaries = entries.filter(e => e.role === 'compactor');
  report('main', main);
  report('main after first request', main.slice(1));
  report('compactor', summaries);
  const hit = report('overall', entries);
  const reopened = await readMemory(dir);
  const exact = records.filter((s,i) => reopened.zoom(i, 1).endsWith(s)).length;
  const ranked = records.filter((_, i) =>
    reopened.retrieval.search(`migration ${i} release reference`, { before: records.length })[0]?.entry.i === i).length;
  console.log({ correct, probes: probes.length, exact, ranked, originals: records.length, errors, warnings });
  assert.deepEqual([...errors, ...warnings], []);
  assert.ok(entries.every(e => e.provider === provider && e.model === model));
  assert.ok(main.length >= probes.length && summaries.length > 0);
  assert.equal(exact, records.length);
  assert.equal(ranked, records.length);
  assert.equal(correct, probes.length);
  assert.ok(hit >= 0.95, 'Overall cached input below 95%');
}
