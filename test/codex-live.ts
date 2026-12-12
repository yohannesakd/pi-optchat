// Explicit opt-in. Exercises the Pi subscription and sends synthetic or explicitly supplied records to Codex.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager, getAgentDir } from '@earendil-works/pi-coding-agent';
import { record } from '../src/core/cache.ts';
import { readCodingReplay } from './coding-replay.ts';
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

  createCodexProfile('bench');
  const dir = profilePath('bench'), config = loadConfig(dir);
  assert.deepEqual(config.main, { provider, model, thinking: 'medium' });
  assert.deepEqual(config.compactor, { provider, model: 'gpt-6-luna', thinking: 'low' });
  assert.ok(runtime.getModel(provider, config.compactor.model), 'Luna unavailable');
  assert.equal(config.codexFastCompaction, false);
  assert.equal(config.treeArity, 8);
  assert.equal(config.contextFreeMerges, true);
  const mode = process.argv[2] ?? 'standard';
  assert.ok(['standard', 'baseline', 'long', 'replay'].includes(mode), 'Expected standard, baseline, long or replay');
  if (mode === 'replay' && !process.argv[3]) throw new Error('Supply a pre-redacted replay JSON file.');
  const replay = mode === 'replay' ? readCodingReplay(process.argv[3]) : undefined;
  const fold = !!replay && process.argv[4] === '--fold';
  // Stress recall by seeding with one eighth of the normal view, then reopen in regular Pi.
  const budget = fold ? VIEW / 8 : VIEW;
  if (!replay) {
    // Match the original guided workload. Only the unguided replay needs search.
    config.memorySearch = false;
    config.contextFreeMerges = mode !== 'baseline';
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
  }, { budget, arity: config.treeArity, jobs: config.jobs, contextFreeMerges: () => config.contextFreeMerges, warn: e => errors.push(e) });
  const { records, probes } = replay ?? synthetic(mode);
  try {
    for (const row of records) memory.append(row.kind, row.text);
    await memory.settle(AbortSignal.timeout(300000), 'tree');
    assert.equal(errors.length, 0, errors.join('\n'));
    const bytes = records.reduce((n, row) => n + Buffer.byteLength(row.text), 0);
    const folded = memory.view.some(part => part.l > 0);
    console.log({ bytes, budget, leaves, folded, seedCalls: ledger.entries.length });
    if (fold) assert.ok(folded, 'Supply more records to exercise view folding');
    if (mode === 'long') {
      assert.ok(bytes > 2 * VIEW);
      assert.equal(leaves, records.filter(row => Buffer.byteLength(row.text) > NODE).length);
      assert.ok(leaves > 0 && folded);
    }
  } finally { await memory.close(); }
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off' });
  // Compare consecutive logical requests before transport. Never log the prompt or the cache key.
  let previous = Buffer.alloc(0), lastTurn = -1, turn = 0;
  const prefetchTurns = new Set<number>();
  const prefixes: { turn: number; step: boolean; bytes: number; shared: number }[] = [];
  const loader = new DefaultResourceLoader({ cwd: home, agentDir: getAgentDir(), settingsManager,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat, pi => {
      pi.on('before_provider_request', ({ payload }) => {
        if (!record(payload) || !Array.isArray(payload.input)) return;
        const current = Buffer.from(JSON.stringify([payload.tools, payload.instructions, payload.input]));
        if (current.includes('[Historical search excerpt,')) prefetchTurns.add(turn);
        let shared = 0;
        while (shared < previous.length && shared < current.length && previous[shared] === current[shared]) shared++;
        prefixes.push({ turn, step: lastTurn === turn, bytes: current.length, shared });
        previous = current;
        lastTurn = turn;
      });
    }] });
  await loader.reload();
  const manager = SessionManager.inMemory();
  manager.appendCustomEntry('optchat.profile', { name: 'bench' });
  const { session } = await createAgentSession({ cwd: home, modelRuntime: runtime, model: astra, thinkingLevel: 'medium',
    resourceLoader: loader, settingsManager, sessionManager: manager, tools: replay ? ['zoom', 'search'] : ['zoom'] });
  let correct = 0, retries = 0;
  const misses: number[] = [];
  const calls = { search: 0, excerpts: 0, zoom: 0 };
  session.subscribe(event => {
    if (event.type === 'auto_retry_start') retries++;
    if (event.type !== 'tool_execution_start') return;
    if (event.toolName === 'zoom') calls.zoom++;
    if (event.toolName === 'search') {
      calls.search++;
      if (record(event.args) && event.args.mode === 'excerpt') calls.excerpts++;
    }
  });

  function report(label: string, rows: UsageEntry[]) {
    let input = 0, cached = 0, output = 0, ledgerUsd = 0;
    for (const { usage: u } of rows) {
      input += u.input + u.cacheRead + u.cacheWrite;
      cached += u.cacheRead;
      output += u.output;
      ledgerUsd += u.cost.total;
    }
    const share = input ? cached / input : 0;
    console.log({ label, calls: rows.length, input, cached, output, percent: 100 * share, ledgerUsd });
    return share;
  }
  try {
    await session.bindExtensions({ onError: e => errors.push(e.error) });
    assert.equal(session.thinkingLevel, 'medium');
    for (const [i, probe] of probes.entries()) {
      turn = i + 1;
      await session.prompt(probe.question, { expandPromptTemplates: false });
      const last = session.messages.at(-1);
      assert.ok(last?.role === 'assistant');
      assert.equal(last.stopReason, 'stop', last.errorMessage);
      if (session.getLastAssistantText()?.trim() === probe.answer) correct++;
      else misses.push(i + 1);
      if (i === 39 && mode === 'standard') report('first 40 turns including seed', readUsage(dir).entries);
    }
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
  const { entries, warnings } = readUsage(dir);
  const main = entries.filter(e => e.role === 'main'), summaries = entries.filter(e => e.role === 'compactor');
  assert.ok(prefixes.length, 'Missing Codex request telemetry');
  if (process.env.BENCH_TRACE === '1') for (const row of prefixes) console.log({ prefix: row });
  for (const step of [false, true]) {
    const rows = prefixes.slice(1).filter(row => row.step === step);
    const bytes = rows.reduce((sum, row) => sum + row.bytes, 0);
    const shared = rows.reduce((sum, row) => sum + row.shared, 0);
    if (bytes) console.log({ boundary: step ? 'within turn' : 'between turns', requests: rows.length, bytes, shared, percent: 100 * shared / bytes });
  }
  report('main', main);
  report('main after first request', main.slice(1));
  report('compactor', summaries);
  const hit = report('overall', entries);
  const reopened = await readMemory(dir);
  const exact = records.filter((row, i) => reopened.text(i) === row.text).length;
  const ranked = replay ? undefined : records.filter((_, i) =>
    reopened.retrieval.search(`migration ${i} release reference`, { before: records.length })[0]?.entry.i === i).length;
  console.log({ correct, misses, retries, calls, prefetched: prefetchTurns.size, probes: probes.length, exact, ranked, originals: records.length, errors, warnings });
  assert.deepEqual([...errors, ...warnings], []);
  assert.ok(entries.every(e => e.provider === provider && e.model === (e.role === 'compactor' ? config.compactor.model : model)));
  assert.ok(main.length >= probes.length && summaries.length > 0);
  assert.equal(exact, records.length);
  if (!replay) assert.equal(ranked, records.length);
  assert.equal(correct, probes.length);
  if (mode === 'standard') assert.ok(hit >= 0.95, 'Overall cached input below 95%');
}

function synthetic(mode: string) {
  const references = Array.from({ length: mode === 'long' ? 384 : 320 }, (_, i) => createHash('sha256').update(`release-${i}`).digest('hex').slice(0, 12));
  const lines = references.map((reference, i) =>
    `Migration ${i} for shard ${i % 23}. Release reference ${reference}. ` +
    Array.from({ length: mode === 'long' && i % 40 === 0 ? 300 : 5 }, (_, j) => `Batch ${j} processed ${(i+1)*(j+3)} rows in ${i+j+2} ms with ${i%7} skipped duplicates.`).join(' '));
  const indices = mode === 'long' ? lines.flatMap((line, i) => Buffer.byteLength(line) > NODE ? [i] : [])
    : Array.from({ length: mode === 'baseline' ? 40 : 96 }, (_, i) => (i * 137 + 3) % lines.length);
  const records = lines.map(text => ({ kind: 'user' as const, text }));
  const probes = indices.map(i => ({
    question: `Give only the release reference for migration ${i}. Use zoom on message ${i} if needed.`, answer: references[i],
  }));
  return { records, probes };
}
