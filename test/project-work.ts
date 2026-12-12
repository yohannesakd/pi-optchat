import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const projects = [
  ['Parcel', 'package weight', 'grams', 'route to manual handling', 'weightGrams'],
  ['Atlas', 'map tile size', 'bytes', 'skip the local cache', 'tileBytes'],
  ['Ripple', 'audio clip duration', 'milliseconds', 'queue an offline render', 'durationMs'],
  ['Gallery', 'image width', 'pixels', 'serve a thumbnail', 'widthPx'],
  ['Ledger', 'invoice total', 'cents', 'request a second review', 'totalCents'],
  ['Relay', 'queue depth', 'jobs', 'pause the producer', 'pendingJobs'],
  ['Beacon', 'delivery lag', 'seconds', 'flag the display as stale', 'ageSeconds'],
  ['Folio', 'document length', 'pages', 'split the print job', 'pages'],
];
const sites = 'Orchard Elm Harbor Pine Lake Maple Summit Stone Cedar Willow Park Coast Meadow Fern Ocean Palm Valley River Spring Mill Cloud Ridge Grove Cliff Woods Peak Creek Birch Marsh Field Forest Bridge'.split(' ');
const key = (n: number, tag: string) => createHash('sha256').update(tag + n).digest('hex').slice(0, 8);
export type Rule = { limit: number; inclusive: boolean; missing: boolean; event: string };
export function feature(n: number) {
  const [project, metric, unit, action, field] = projects[n % projects.length];
  const site = sites[Math.floor(n / projects.length)];
  const name = project + ' ' + site;
  const seed = parseInt(key(n, 'release'), 16);
  const old = 40 + seed % 930;
  const rule = { limit: old + 1 + seed % 17, inclusive: !!(seed & 64), missing: !!(seed & 256), event: 'evt_' + key(n, 'analytics') };
  const incident = 'case_' + key(n, 'ci');
  const report = [name + ' • integration suite • ' + incident, 'FAIL ' + field + ' at the configured cutoff',
    'FAIL telemetry snapshot for ' + site, 'PASS explicit zero, positive sample, serialization',
    'Mobile and batch clients share the same evaluator. Missing samples arrive as null.'].join('\n');
  return { name, project, site, metric, unit, field, action, old, rule, incident, report };
}

export type Task = { prompt: string; kind?: string; source?: number; answer?: string; rule?: Rule; track?: string; transformation?: number; port?: boolean };
export function sprint(n: number): Task[] {
  const f = feature(n), { name, unit, action, metric, rule } = f;
  const local = n * 20;
  // Rotate recent, medium, long and earliest projects. Avoid a port within the same codebase.
  const prior = (delta: number) => {
    const i = Math.max(0, n - delta);
    return i % projects.length === n % projects.length && n ? i + 1 : i;
  };
  const from = prior([1, 21, 83, n - n % 7][n % 4] || 1);
  const src = feature(from);
  const ci = prior(n % 3 === 0 ? 11 : 57);
  const history = prior(n % 2 ? 35 : 113);
  const current = prior(n % 5 === 0 ? n : 13);
  const changed = feature(current);
  const adjustments = [
    { limit: src.rule.limit, inclusive: src.rule.inclusive, request: 'keep the same numeric cutoff and equality behavior' },
    { limit: src.rule.limit * 2, inclusive: src.rule.inclusive, request: 'double the numeric cutoff for our sampling rate and keep the equality behavior' },
    { limit: src.rule.limit, inclusive: !src.rule.inclusive, request: 'keep the same cutoff but reverse how equality is handled' },
  ];
  const change = adjustments[n % adjustments.length];
  const port = { limit: change.limit, inclusive: change.inclusive, event: src.rule.event, missing: !src.rule.missing };
  const check = (kind: string, source: number, answer: string, prompt: string): Task =>
    ({ kind, source, answer, prompt: prompt + ' Reply with the value alone, no units or punctuation.' });
  return [
    { prompt: 'Switch to ' + name + '. We use ' + metric + ' in ' + unit + ' to decide when to ' + action +
      '. Read the active module with inspect_module. What risks do you see? Two short bullets.' },
    { prompt: ['Which edge case would you reproduce first?', 'Could the batch client behave differently?', 'What do we need to know from product?', 'How would you keep the API compatible?'][n % 4] + ' One sentence.' },
    { prompt: name + ' product decision: initial cutoff is ' + f.old + ' ' + unit + '. ' +
      (rule.inclusive ? 'Trigger at equality too.' : 'Only trigger strictly above it.') + ' Keep zero valid. Give me a boundary test in one line.' },
    { prompt: 'New constraint for ' + name + ': null inputs must ' + (rule.missing ? 'trigger the action' : 'skip the action') +
      '. Telemetry must use the exact event ' + rule.event + ' whenever triggered. What should the null test assert?' },
    { prompt: 'Pull the latest CI report for ' + name + ' with ci_report. Summarize the failures without quoting the case number.' },
    { prompt: 'Does that look like one bug or two? Give me one short reason.' },
    { prompt: 'Change of plan for ' + name + '. The approved cutoff is now ' + rule.limit + ' ' + unit +
      '. Keep the original equality and missing-input behavior. Tell me only which boundary examples to update.' },
    { prompt: 'Apply the revised contract to ' + name + ' using edit_rule. Preserve the telemetry event and null behavior. Keep the reply brief.',
      kind: 'local edit', source: local + 4, rule, track: rule.event },
    { prompt: 'Run module_tests on that change. What does the output prove and what is still untested? Two short sentences.' },
    check('tool recall', ci * 20 + 5, feature(ci).incident, 'What case number did CI assign to ' + feature(ci).name + '?'),
    { prompt: ['Draft a one-line release note for ', 'Give me a rollback condition for ', 'Suggest a regression test name for ', 'Write a concise review comment about '][n % 4] + name + '. Omit identifiers.' },
    check('superseded', history * 20 + 3, String(feature(history).old), 'Before product revised it, what was the original cutoff for ' + feature(history).name + '?'),
    { prompt: 'Back to ' + name + '. We need a separate compatibility adapter for ' + src.name + '. Inspect its new stub with inspect_module. Which field does it read? One line.', port: true },
    { prompt: 'For that adapter, start from the final ' + src.name + ' contract. Keep its exact telemetry event. For this adapter only, ' + change.request + '. Null must ' +
      (port.missing ? 'trigger' : 'skip') + '. Implement with edit_rule now. Do not change the main module. Brief reply.',
      kind: n ? 'cross-project edit' : 'local adapter', transformation: n % adjustments.length, source: from * 20 + 4, rule: port, track: port.event, port: true },
    { prompt: 'Run module_tests on the adapter. Is the boundary inclusive? One sentence.', port: true },
    { prompt: 'In one line, explain a test that would catch the adapter behavior accidentally leaking into the main module.', port: true },
    check('current', current * 20 + 7, String(changed.rule.limit), 'What is the final approved cutoff for ' + changed.name + '?'),
    { prompt: 'Review the main ' + name + ' module again with inspect_module. Does it still follow our product decision? Briefly explain.' },
    { prompt: ['What would you log to detect regressions?', 'What dashboard signal would you watch during rollout?', 'What could still surprise a client?', 'Which test belongs in both clients?'][n % 4] + ' Keep it to one line.' },
    { prompt: 'Write a two-sentence handoff for ' + name + '. Include a concrete next step. Do not claim a deployment or repeat the IDs.' },
  ];
}

// Only typed literals enter executable files. No model-supplied paths, expressions or shell commands.
export function moduleFile(home: string, n: number, port: boolean) {
  const { project, site, field } = feature(n);
  const dir = join(home, 'projects', project, site);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, port ? 'compat.mjs' : 'main.mjs');
  const container = ['parcel', 'tile', 'clip', 'asset', 'invoice', 'queue', 'delivery', 'document'][n % projects.length];
  const accessor = port ? 'input.sample' : 'input.' + container + '?.' + field;
  let current: Rule | undefined;
  function edit(rule: Rule) {
    if (!Number.isSafeInteger(rule.limit) || typeof rule.inclusive !== 'boolean' || typeof rule.missing !== 'boolean' ||
      typeof rule.event !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(rule.event)) throw new Error('Invalid rule literals');
    current = rule;
    writeFileSync(path, `export function evaluate(input) {
  const ${field} = ${accessor};
  const triggered = ${field} == null ? ${rule.missing} : ${field} ${rule.inclusive ? '>=' : '>'} ${rule.limit};
  return triggered ? ${JSON.stringify(rule.event)} : null;
}
`);
  }
  edit({ limit: 0, inclusive: true, missing: false, event: 'pending' });
  return {
    edit, current: () => current, read: () => readFileSync(path, 'utf8'),
    async run(rule: Rule) {
      const { evaluate } = await import('data:text/javascript,' + encodeURIComponent(readFileSync(path, 'utf8')));
      const inputs = [0, rule.limit - 1, rule.limit, rule.limit + 1, null];
      return inputs.map(value => ({ value, actual: evaluate(port ? { sample: value } : { [container]: { [field]: value } }) }));
    },
  };
}

export function grade(rule: Rule, results: { value: number | null; actual: string | null }[]) {
  const expected = [null, null, rule.inclusive ? rule.event : null, rule.event, rule.missing ? rule.event : null];
  return expected.map((event, i) => results[i]?.actual === event);
}
