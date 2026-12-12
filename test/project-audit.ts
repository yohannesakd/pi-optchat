// Offline audit. Safe to read during a run. Ignore the last line until its newline is written.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readMemory } from '../src/memory.ts';
import { loadUsage, summarizeUsage, type UsageEntry } from '../src/usage-record.ts';
import { sources } from './project-evidence.ts';
import { feature, sprint, type Task } from './project-work.ts';

const home = process.argv[2];
assert.ok(home, 'Supply a project benchmark directory');
const dir = join(home, 'profiles', 'projects');
const lines = (name: string) => {
  const path = join(home, name + '.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').slice(0, -1).map(s => JSON.parse(s)) : [];
};
type Row = Task & { turn: number; reply: string; channels: string[]; calls: string[]; correct?: boolean;
  checks?: boolean[]; retries: number; requests: number; ms: number; actual?: Task['rule'] };
const separateExcerpts = JSON.parse(readFileSync(join(home, 'plan.json'), 'utf8')).separateExcerpts === true;
const rows: Row[] = lines('turns');
const events = lines('events');
const requests = lines('requests').filter(r => r.turn <= rows.length);
const trace = lines('tools').filter(t => t.turn <= rows.length);
const reports = trace.filter(t => t.text !== undefined);
const memory = await readMemory(dir);
const users = memory.root.filter(e => e.kind === 'user').map(e => e.i);
const { entries, invalid, torn } = loadUsage(dir, true);
const main = entries.filter(e => e.role === 'main');
const plan = Array.from({ length: 250 }, (_, n) => sprint(n)).flat();
const finished = events.at(-1)?.completed === plan.length;
const missing: number[] = [], mismatched: number[] = [], missingReports: number[] = [];
const scored = rows.filter(r => r.kind);
const fileDrift: number[] = [];
const verifiedReports = new Set<number>();
for (const t of reports) if (t.name === 'ci_report' && t.text === feature(Math.floor((t.turn - 1) / 20)).report)
  verifiedReports.add(t.turn);
for (const [i, row] of rows.entries()) {
  const task = plan[i];
  assert.equal(row.turn, i + 1);
  assert.equal(row.prompt, task.prompt);
  assert.equal(row.kind, task.kind);
  assert.equal(row.source, task.source);
  if (users[i] === undefined || memory.text(users[i]) !== row.prompt) missing.push(row.turn);
  if (task.rule) {
    const { project, site } = feature(Math.floor(i / 20));
    if (row.actual) {
      const file = join(home, 'projects', project, site, task.port ? 'compat.mjs' : 'main.mjs');
      const code = readFileSync(file, 'utf8');
      if (!code.includes('== null ? ' + row.actual.missing + ' : ') ||
        !code.includes((row.actual.inclusive ? ' >= ' : ' > ') + row.actual.limit + ';') ||
        !code.includes(JSON.stringify(row.actual.event))) fileDrift.push(row.turn);
    }
    const exact = task.rule.event === row.actual?.event && task.rule.limit === row.actual.limit &&
      task.rule.inclusive === row.actual.inclusive && task.rule.missing === row.actual.missing;
    assert.equal(row.correct, exact && row.calls.includes('edit_rule') && row.checks?.length === 5 && row.checks.every(Boolean));
  } else if (task.answer) assert.equal(row.correct, task.answer === row.reply);
  if (row.kind === 'tool recall' && !verifiedReports.has(task.source!))
    missingReports.push(row.turn);
  if (users[i] !== undefined) {
    const block = memory.root.slice(users[i], users[i + 1]);
    const answers = block.slice(block.findLastIndex(e => e.kind !== 'talk') + 1);
    if (answers.map(e => memory.text(e.i)).join('').trim() !== row.reply) mismatched.push(row.turn);
  }
}
function score(list: Row[]) {
  return { correct: list.filter(r => r.correct).length, total: list.length };
}
function split(key: (r: Row) => string, list = scored) {
  return Object.fromEntries([...new Set(list.map(key))].map(k => [k, score(list.filter(r => key(r) === k))]));
}
function usage(list: UsageEntry[]) {
  const { total: u } = summarizeUsage(list);
  const input = u.input + u.cacheRead + u.cacheWrite;
  return { calls: list.length, input, cached: u.cacheRead, output: u.output, cold: list.filter(e => !e.usage.cacheRead).length,
    percent: input ? +(100 * u.cacheRead / input).toFixed(3) : null, usd: +u.cost.total.toFixed(6) };
}
const tools = ['search', 'zoom', 'edit_rule', 'inspect_module', 'module_tests', 'ci_report'];
const misses = scored.filter(r => !r.correct);
const transfers = scored.filter(r => r.kind === 'cross-project edit');
// Record numbers distinguish seeing the original decision from seeing the same value in a later reply.
const lookups = scored.filter(r => r.calls.some(t => t === 'search' || t === 'zoom'));
function directEvidence(row: Row, turn = row.source!) {
  const start = users[turn - 1], end = users[turn];
  const source = row.kind === 'tool recall' ? memory.root.slice(start, end).find(e =>
    e.kind === 'echo' && memory.text(e.i).includes(row.answer!))?.i : start;
  if (source === undefined) return 'source absent';
  const lines = reports.filter(t => t.turn === row.turn && !t.error && ['search', 'zoom'].includes(t.name))
    .flatMap(t => t.text.split('\n') as string[]);
  const ids = lines.map(line => line.match(/^(?:  (?:prev|next) )?(\d+)(?: \(in [0-9+]+\))?(?: · |\+1\|| [a-z]+:)/)?.[1]);
  return ids.includes(String(source)) ? 'original returned' : 'no original detected';
}
const timestamp = events.find(e => e.start)?.start;
const elapsed = rows.reduce((ms, r) => ms + r.ms, 0);
const channel = (r: Row) => r.channels.map(k =>
  k === 'conversation' && !separateExcerpts ? 'conversation or excerpt' : k).join(' + ') || 'unseen';
function age(row: Row) {
  const distance = row.turn - (row.rule ? sources(row).cutoff! : row.source!);
  return distance < 100 ? '<100' : distance < 500 ? '100-499' : distance < 1500 ? '500-1499' : distance < 3000 ? '1500-2999' : '3000+';
}
const attempts = rows.reduce((n, r) => n + r.requests, 0);
// The previous serialization closes with two brackets. An appended request replaces both.
const changed = (r: { priorBytes: number; shared: number }) => r.priorBytes > 0 && r.shared < r.priorBytes - 2;
const aligned = requests.length === attempts && main.length === attempts;
const prefix = aligned ? {
  changed: usage(main.filter((_, i) => changed(requests[i]))),
  stable: usage(main.filter((_, i) => i > 0 && !changed(requests[i]))),
  afterChange: usage(main.filter((_, i) => i > 0 && changed(requests[i - 1]))),
} : undefined;
const blocks = [];
let offset = 0;
for (let i = 0; i < rows.length; i += 500) {
  const batch = rows.slice(i, i + 500);
  const count = batch.reduce((n, r) => n + r.requests, 0);
  blocks.push({ through: i + batch.length, ...score(batch.filter(r => r.kind)), main: aligned ? usage(main.slice(offset, offset + count)) : undefined,
    transfers: score(batch.filter(r => r.kind === 'cross-project edit')),
    lookupTurns: batch.filter(r => r.calls.includes('search') || r.calls.includes('zoom')).length,
    msPerTurn: Math.round(batch.reduce((n, r) => n + r.ms, 0) / batch.length) });
  offset += count;
}
console.log(JSON.stringify({
  finished, failed: !!events.at(-1)?.failure, turns: rows.length, started: timestamp && new Date(timestamp), seconds: Math.round(elapsed / 1000),
  fileDrift, ciReports: verifiedReports.size, records: memory.root.length, folded: memory.view.filter(p => p.l > 0).length, missing, mismatched, missingReports,
  score: score(scored), byTask: split(r => r.kind!), transferByTransform: split(r => ['copy', 'double', 'reverse'][r.transformation!], transfers),
  transferByCutoffAge: split(age, transfers),
  recallByAge: split(age, scored.filter(r => r.answer)),
  markerVisibility: split(channel, scored.filter(r => !!r.track || r.kind === 'tool recall')),
  numericOccurrences: split(channel, scored.filter(r => r.kind === 'current' || r.kind === 'superseded')),
  transferFields: Object.fromEntries((['event', 'limit', 'inclusive', 'missing'] as const).map(k =>
    [k, transfers.filter(r => r.actual?.[k] === r.rule?.[k]).length])),
  originalInToolOutput: split(r => directEvidence(r), lookups.filter(r => !r.rule)),
  editSourcesInToolOutput: Object.fromEntries((['event', 'cutoff', 'equality'] as const).map(field =>
    [field, split(r => directEvidence(r, sources(r)[field]), lookups.filter(r => !!r.rule))])),
  visibleMarker: split(r => r.channels.length ? 'present' : 'absent', transfers),
  explicitLookup: split(r => r.calls.some(t => t === 'search' || t === 'zoom') ? 'yes' : 'no'),
  misses: misses.slice(-20).map(r => ({ turn: r.turn, kind: r.kind, sources: sources(r), channels: channel(r), calls: r.calls })),
  calls: Object.fromEntries(tools.map(name => [name, reports.filter(t => t.name === name).length])),
  retries: rows.reduce((n, r) => n + r.retries, 0), toolErrors: reports.filter(t => t.error).length,
  exactRecall: score(scored.filter(r => r.answer)), edits: score(scored.filter(r => r.rule)),
  lastTransport: lines('transport').at(-1), attempts, requests: requests.length,
  efforts: [...new Set(requests.map(r => r.effort))], models: [...new Set(entries.map(e => e.model))],
  prefixChanges: requests.filter(changed).length, prefix,
  usageAligned: aligned,
  main: usage(main), warm: usage(main.slice(1)), compactor: usage(entries.filter(e => e.role === 'compactor')),
  all: usage(entries), invalid, torn, blocks,
}, null, 2));
if (process.argv.includes('--require-complete')) assert.ok(finished, 'Incomplete project run');
if (finished) {
  const starts = events.filter(e => e.start).map(e => e.turn);
  assert.deepEqual(starts, plan.map((_, i) => i + 1));
  assert.equal(new Set(main.map(e => e.session)).size, 1);
  assert.ok(main[0]?.session);
  assert.equal(scored.length, plan.filter(t => t.kind).length);
  assert.equal(rows.length, plan.length);
  assert.equal(users.length, plan.length);
  assert.deepEqual([...missing, ...mismatched], []);
  assert.equal(attempts, requests.length);
  assert.ok(!invalid && !torn);
  assert.ok(requests.every(r => r.effort === 'high' && r.model === 'gpt-6-luna'));
}
