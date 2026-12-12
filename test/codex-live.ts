// Explicit opt-in. Exercises the Pi subscription and writes only synthetic memory to a temporary profile.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager, getAgentDir } from '@earendil-works/pi-coding-agent';
import { createCodexProfile, provider, model } from '../examples/codex-profile.ts';
import { createCompressor } from '../src/compactor.ts';
import optchat from '../src/index.ts';
import { NODE, VIEW } from '../src/core/memory.ts';
import { readMemory, Memory } from '../src/memory.ts';
import { loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { UsageLedger, type UsageEntry } from '../src/usage.ts';
import { readUsage } from '../src/usage-record.ts';

const home = process.env.OPTCHAT_HOME = mkdtempSync(join(tmpdir(), 'astra-'));
try {
  await benchmark();
} catch (error) {
  console.error('Failed benchmark profile retained at', home);
  throw error;
}
rmSync(home, { recursive: true, force: true });

async function benchmark() {
  const runtime = await ModelRuntime.create({ modelsPath: 'examples/codex.json', modelsStorePath: join(home, 'models-store.json') });
  const astra = runtime.getModel(provider, model);
  assert.ok(astra, 'Missing Astra 6.3 in examples/codex.json');
  assert.ok(runtime.isUsingOAuth(provider), 'Log in to OpenAI Codex with Pi first.');
  const rate = astra.cost;
  createCodexProfile('bench');
  const dir = profilePath('bench'), config = loadConfig(dir);
  assert.deepEqual(config.main, { provider, model, thinking: 'medium' });
  assert.deepEqual(config.compactor, { provider, model, thinking: 'low' });
  assert.equal(config.codexFastCompaction, true);
  assert.equal(config.treeArity, 8);
  assert.equal(config.contextFreeMerges, true);
  const mode = process.argv[2] ?? 'standard';
  assert.ok(['standard', 'baseline', 'long'].includes(mode), 'Expected standard, baseline or long');
  if (mode === 'baseline') {
    config.contextFreeMerges = false;
    saveConfig(dir, config);
  }
  console.log({ mode, main: config.main, compactor: config.compactor, fast: config.codexFastCompaction });
  const ledger = new UsageLedger(dir);
  const errors: string[] = [];
  const compress = createCompressor(new ModelRegistry(runtime), () => config.compactor, {
    fast: () => config.codexFastCompaction, onUsage: m => ledger.compression(m, 'compactor', 'seed'),
  });
  let leaves = 0;
  const memory = await Memory.open(dir, (input, signal) => {
    if (input.part.l === 0) leaves++;
    return compress(input, signal);
  }, { arity: config.treeArity, jobs: config.jobs, contextFreeMerges: () => config.contextFreeMerges, warn: e => errors.push(e) });
  const references = Array.from({ length: mode === 'long' ? 384 : 320 }, (_, i) => createHash('sha256').update(`release-${i}`).digest('hex').slice(0, 12));
  const records = references.map((reference, i) =>
    `Migration ${i} for shard ${i % 23}. Release reference ${reference}. ` +
    Array.from({ length: mode === 'long' && i % 40 === 0 ? 300 : 5 }, (_, j) => `Batch ${j} processed ${(i+1)*(j+3)} rows in ${i+j+2} ms with ${i%7} skipped duplicates.`).join(' '));
  try {
    for (const line of records) memory.append('user', line);
    await memory.settle(AbortSignal.timeout(300000), 'tree');
    assert.equal(errors.length, 0, errors.join('\n'));
    const bytes = Buffer.byteLength(records.join(''));
    const folded = memory.view.some(part => part.l > 0);
    console.log({ bytes, leaves, folded, seedCalls: ledger.entries.length });
    if (mode === 'long') {
      assert.ok(bytes > 2 * VIEW);
      assert.equal(leaves, records.filter(line => Buffer.byteLength(line) > NODE).length);
      assert.ok(leaves > 0 && folded);
    }
  } finally { await memory.close(); }
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off' });
  const loader = new DefaultResourceLoader({ cwd: home, agentDir: getAgentDir(), settingsManager,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
  await loader.reload();
  const manager = SessionManager.inMemory();
  manager.appendCustomEntry('optchat.profile', { name: 'bench' });
  const { session } = await createAgentSession({ cwd: home, modelRuntime: runtime, model: astra, thinkingLevel: 'medium',
    resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom'] });
  const probes = mode === 'long' ? records.flatMap((line, i) => Buffer.byteLength(line) > NODE ? [i] : [])
    : Array.from({ length: mode === 'baseline' ? 40 : 96 }, (_, i) => (i * 137 + 3) % records.length);
  let correct = 0, retries = 0;
  session.subscribe(event => { if (event.type === 'auto_retry_start') retries++; });

  function report(label: string, rows: UsageEntry[]) {
    let input = 0, cached = 0, output = 0, requestedUsd = 0, ledgerUsd = 0;
    for (const { usage: u, role } of rows) {
      input += u.input + u.cacheRead + u.cacheWrite;
      cached += u.cacheRead;
      output += u.output;
      // API equivalent at requested tiers. Subscription usage does not establish a billed price.
      ledgerUsd += u.cost.total;
      requestedUsd += (rate.input * u.input + rate.cacheRead * u.cacheRead + rate.cacheWrite * u.cacheWrite + rate.output * u.output) * (role === 'compactor' && config.codexFastCompaction ? 2 : 1) / 1e6;
    }
    console.log({ label, calls: rows.length, input, cached, output, percent: 100 * cached / input, ledgerUsd, requestedUsd });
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
      if (session.getLastAssistantText()?.trim() === references[i]) correct++;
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
  console.log({ correct, retries, probes: probes.length, exact, ranked, originals: records.length, errors, warnings });
  assert.deepEqual([...errors, ...warnings], []);
  assert.ok(entries.every(e => e.provider === provider && e.model === model));
  assert.ok(main.length >= probes.length && summaries.length > 0);
  assert.equal(exact, records.length);
  assert.equal(ranked, records.length);
  assert.equal(correct, probes.length);
  if (mode === 'standard') assert.ok(hit >= 0.95, 'Overall cached input below 95%');
}
