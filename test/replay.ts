// Reconstruct the visible conversation from a synthetic benchmark. No provider or Pi session.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readMemory } from '../src/memory.ts';
import { workload } from './endurance-workload.ts';

const home = process.argv[2];
assert.ok(home, 'Pass the directory printed by bench:memory or bench:endurance.');
const memory = await readMemory(join(home, 'profiles', 'endurance'));
const turns = readFileSync(join(home, 'turns.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
const starts = memory.root.filter(e => e.kind === 'user').slice(-turns.length);
assert.equal(starts.length, turns.length);
let correct = 0, scored = 0;
for (const [i, row] of turns.entries()) {
  const { turn, reply } = row;
  assert.equal(turn, i + 1);
  const { prompt, answer, source } = row.prompt === undefined ? workload[i] : { ...row, answer: row.expected };
  const block = memory.root.slice(starts[i].i, starts[i + 1]?.i);
  assert.equal(memory.text(block[0].i), prompt);
  const final = block.slice(block.findLastIndex(e => e.kind !== 'talk') + 1);
  assert.equal(final.map(e => memory.text(e.i)).join('').trim(), reply);
  console.log('\nTurn', turn, prompt);
  for (const entry of block.slice(1)) {
    if (['tool', 'echo', 'talk'].includes(entry.kind)) console.log(entry.kind, memory.text(entry.i));
  }
  if (answer !== undefined) {
    scored++;
    if (reply === answer) correct++;
    console.log(reply === answer ? 'PASS' : 'MISS', { source, expected: answer, reply });
  }
}
console.log({ correct, scored, turns: turns.length });
assert.equal(correct, scored);
