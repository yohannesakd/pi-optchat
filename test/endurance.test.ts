import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workload, checkpoints } from './endurance-workload.ts';

test('endurance probes refer to distinct, earlier facts and use no message IDs or retrieval hints', () => {
  assert.equal(workload.length, 500);
  const facts = new Set<string>();
  for (const n of checkpoints) {
    const probes = workload.slice(n - 10, n);
    assert.equal(probes.length, 10);
    for (const row of probes) {
      assert.ok(row.answer && row.source && row.source <= n - 10);
      const source = workload[row.source - 1];
      assert.ok((row.category === 'tool' ? source.report : source.prompt)?.includes(row.answer));
      assert.doesNotMatch(row.prompt, /\b(zoom|search\(|message id|build_report)\b/i);
      facts.add(row.source + ':' + row.answer);
    }
  }
  assert.equal(facts.size, 30);
  assert.equal(workload.filter(r => r.report).length, 47);
});
