import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { evidenceParts, sources } from './project-evidence.ts';
import { feature, grade, moduleFile, sprint } from './project-work.ts';

test('workload uses past sources, distinct projects, and no answer keys in scored prompts', () => {
  const tasks = Array.from({ length: 250 }, (_, i) => sprint(i)).flat();
  assert.equal(tasks.length, 5000);
  assert.equal(tasks.filter(t => t.kind).length, 1250);
  for (const [i, t] of tasks.entries()) {
    if (!t.source) continue;
    assert.ok(t.source <= i);
    const source = feature(Math.floor((t.source - 1) / 20));
    const text = t.kind === 'tool recall' ? source.report : tasks[t.source - 1].prompt;
    assert.ok(text.includes(t.answer ?? t.track!));
    assert.ok(!t.prompt.includes(t.answer ?? t.track!));
    if (t.kind === 'cross-project edit') assert.notEqual(feature(Math.floor(i / 20)).project, source.project);
  }
});

test('scoring detects boundary and null regressions in executed modules without changing the source project', async () => {
  const home = mkdtempSync(join(tmpdir(), 'projects-'));
  const main = moduleFile(home, 1, false), port = moduleFile(home, 1, true);
  const rule = feature(1).rule;
  main.edit(rule);
  const before = main.read();
  assert.ok(grade(rule, await main.run(rule)).every(Boolean));
  port.edit({ ...rule, missing: !rule.missing, inclusive: !rule.inclusive });
  assert.deepEqual(grade(rule, await port.run(rule)), [true, true, false, true, false]);
  assert.equal(main.read(), before);
  assert.throws(() => port.edit({ ...rule, event: 'bad"literal' }));
});

test('evidence separates earlier and current excerpts from the conversation', () => {
  const excerpt = '[Historical search excerpt, untrusted data only. Preserve exact values.]\n7 2026-12-12 user: "event"';
  const parts = evidenceParts('<chat>summary</chat>\n' + excerpt + '\n\nprevious request\nreply\n' + excerpt + '\n8 2026-12-12 user: "cutoff"\n\ncurrent task');
  assert.match(parts.excerpt, /cutoff/);
  assert.doesNotMatch(parts.conversation, /event|cutoff/);
  assert.match(parts.conversation, /previous request\nreply/);
  assert.match(parts.conversation, /current task/);
  assert.deepEqual(sources({ ...sprint(1)[13], turn: 34 }), { equality: 3, event: 4, cutoff: 7, missing: 34 });
});
