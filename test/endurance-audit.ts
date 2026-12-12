// Offline verification in a fresh process. Reads only the supplied benchmark directory.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { head } from '../src/core/memory.ts';
import { RANKED_SEARCH_DEFAULT_LIMIT } from '../src/core/retrieval.ts';
import { readMemory } from '../src/memory.ts';
import { loadUsage, type UsageEntry } from '../src/usage-record.ts';
import { boundaries, workload } from './endurance-workload.ts';

const home = process.argv[2];
assert.ok(home, 'Pass the directory printed by bench:endurance.');
const dir = join(home, 'profiles', 'endurance');
const lines = (file: string) => {
  const data = readFileSync(file, 'utf8');
  assert.ok(data.endsWith('\n'), 'Torn log: ' + file);
  return data.trimEnd().split('\n').map(line => JSON.parse(line));
};
for (const part of ['main', 'tree']) {
  const folder = join(dir, part);
  for (const name of readdirSync(folder)) if (name.endsWith('.jsonl')) lines(join(folder, name));
}
const memory = await readMemory(dir);
const view = JSON.parse(readFileSync(join(dir, 'view.json'), 'utf8'));
assert.equal(memory.arity, 8);
assert.equal(view.arity, memory.arity);
assert.ok(view.parts.length);
const tree = { nodes: memory.tree.size, arity: memory.arity, pendingLeaves: memory.pending, pendingNodes: memory.progress().total, viewReady: memory.ready };
for (const row of memory.root) {
  assert.equal(memory.zoom(row.i, 1), row.i + '+1|' + head(row) + ': ' + memory.text(row.i));
}
const { entries, invalid, torn } = loadUsage(dir, true);
assert.ok(!invalid && !torn);
const prefixes = lines(join(home, 'prefix.jsonl'));
const turns = lines(join(home, 'turns.jsonl'));
assert.equal(turns.length, workload.length);
const starts = memory.root.filter(row => row.kind === 'user').map(row => row.i);
assert.equal(starts.length, turns.length);
const reportSearch = { queries: 0, first: 0, firstPage: 0, pageSize: RANKED_SEARCH_DEFAULT_LIMIT };
const failed: number[] = [], missing: number[] = [];
for (const [i, row] of workload.entries()) {
  const { turn, reply } = turns[i];
  assert.equal(turn, i + 1);
  const records = memory.root.slice(starts[i], starts[i + 1]);
  assert.equal(memory.text(starts[i]), row.prompt);
  const final = records.slice(records.findLastIndex(e => e.kind !== 'talk') + 1);
  assert.equal(final.map(e => memory.text(e.i)).join('').trim(), reply, 'Final answer mismatch on turn ' + turn);
  if (row.report) {
    const report = records.find(e => e.kind === 'echo' && memory.text(e.i) === 'build_report: ' + row.report);
    if (!report) missing.push(turn);
    assert.ok(row.reportQuery);
    const hits = memory.retrieval.search(row.reportQuery).slice(0, reportSearch.pageSize);
    reportSearch.queries++;
    if (report && hits[0]?.entry.i === report.i) reportSearch.first++;
    if (hits.some(hit => hit.entry.i === report?.i)) reportSearch.firstPage++;
  }
  if (row.answer && reply !== row.answer) failed.push(turn);
}

function totals(rows: UsageEntry[]) {
  let input = 0, cached = 0, output = 0, usd = 0, cold = 0;
  for (const { usage: u } of rows) {
    input += u.input + u.cacheRead + u.cacheWrite;
    cached += u.cacheRead;
    output += u.output;
    usd += u.cost.total;
    if (!u.cacheRead) cold++;
  }
  return { calls: rows.length, input, cached, output, cold, reuse: input ? cached / input : 0, usd };
}

const stages = [];
let previousEnd = 0;
let from = 0;
for (const end of boundaries) {
  const s = JSON.parse(readFileSync(join(home, end + '.json'), 'utf8'));
  assert.equal(s.end, end);
  assert.equal(s.start, previousEnd);
  assert.equal(s.records, starts[end] ?? memory.root.length);
  if (end === turns.length) {
    assert.equal(memory.size, s.viewBytes);
    assert.equal(memory.view.filter(p => p.l > 0).length, s.folded);
    assert.ok(s.folded > 0, 'No merged lines at final checkpoint');
  }
  const interval = entries.slice(from, s.usageRows);
  const main = interval.filter(row => row.role === 'main');
  assert.ok(main.length >= end - s.start);
  const ms = turns.slice(s.start, end).map(t => t.ms).sort((a, b) => a - b);
  const atDepth = entries.slice(0, s.usageRows);
  const requests = prefixes.filter(r => r.turn > s.start && r.turn <= end);
  const warm = requests.slice(1);
  const shared = warm.reduce((sum, r) => sum + r.shared, 0);
  const bytes = warm.reduce((sum, r) => sum + r.bytes, 0);
  const testRows = workload.slice(s.start, end).filter(row => row.answer);
  const expected = testRows.length;
  assert.equal(s.probes.length, expected);
  const middle = Math.floor(ms.length / 2);
  stages.push({ start: s.start, end, records: s.records, bytes: s.bytes, viewBytes: s.viewBytes, mergedLines: s.folded,
    elapsedMs: s.elapsed, reports: s.reportCount, medianMs: (ms[middle] + ms[ms.length - 1 - middle]) / 2, retries: s.retries, tools: s.calls, keyChanges: s.changes,
    sharedByteFraction: bytes ? shared / bytes : 0, keyed: requests.filter(r => r.keyed).length,
    fullRequests: s.transport?.fullContextRequests, deltaRequests: s.transport?.deltaRequests,
    websocketFailures: s.transport?.websocketFailures, wsRequests: s.transport?.requests, reusedConnections: s.transport?.connectionsReused, fallbacks: s.transport?.sseFallbacks,
    main: totals(main), warmMain: totals(main.slice(1)), compactor: totals(interval.filter(row => row.role === 'compactor')),
    cumulative: totals(atDepth), cumulativeMain: totals(atDepth.filter(row => row.role === 'main')),
    sources: testRows.map(row => row.source), correct: expected - failed.filter(t => t > s.start && t <= end).length, probes: expected });
  from = s.usageRows;
  previousEnd = end;
}
assert.equal(from, entries.length);
console.log(JSON.stringify({ failed, missing, tree, reportSearch, stages }, null, 2));
process.exitCode = failed.length || missing.length ? 1 : 0;
