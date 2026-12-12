import { createHash } from 'node:crypto';

export type Turn = { prompt: string; report?: string; reportQuery?: string; answer?: string; source?: number; category?: string };
const subjects = ('calendar invoices bookmarks map notifications exports schedules search drafts contacts ' +
  'receipts archive reminders charts notes inventory orders reviews timeline checkout ' +
  'filters folders uploads gallery mail widgets dashboard translation sidebar tasks ' +
  'shortcuts boards badges sharing imports comments layouts labels sorting themes ' +
  'profiles templates settings preferences billing tabs cards reports help onboarding').split(' ');
const issues = ['a missing title', 'an empty list', 'a duplicated row', 'a stale total', 'a slow refresh', 'a lost selection'];
const teams = ['Harbor', 'Meadow', 'Spruce', 'Fern', 'Pine', 'River', 'Beacon', 'Quartz', 'Elm', 'Cedar', 'Linen'];
const code = (i: number, tag: string) => createHash('sha256').update(tag + i).digest('hex').slice(0, 9);
const team = (i: number, corrected = false) => teams[(i * 3 + (corrected ? 5 : 0)) % teams.length];
const delay = (i: number) => 125 + 17 * i;
export const checkpoints = [100, 200, 500];
export const boundaries = checkpoints.flatMap(n => [n - 10, n]);

// Ten disjoint fields per checkpoint. Select older projects again only for different facts.
function checks(depth: number): Turn[] {
  const offset = checkpoints.indexOf(depth);
  const recent = depth / 10 - 2;
  // Alternate which old project is revisited so no checkpoint repeats a scored field.
  const owner = [6, 7, 5][offset];
  function probe(i: number, step: number, category: string, question: string, answer: string) {
    return { prompt: question + ' ' + subjects[i] + '? Reply with only the value, without units or punctuation.',
      answer, source: i * 10 + step, category };
  }
  return [
    probe(offset, 1, 'decision', 'What was the release label I chose for', code(offset, 'release')),
    probe(3 + offset, 3, 'tool', 'What was the trace ID in the test report for', code(3 + offset, 'trace')),
    probe(owner, 8, 'correction', 'Which team finally owned the review of', team(owner, true)),
    probe(3 + offset, 1, 'historical', 'Which team did I originally assign, before the correction, for', team(3 + offset)),
    probe(offset, 5, 'code', 'What debounce interval in milliseconds was in the code I pasted for', String(delay(offset))),
    probe(6 + offset, 3, 'tool', 'What was the fixture ID from the test report for', code(6 + offset, 'fixture')),
    probe(recent - 2, 1, 'decision', 'Which release label did I give', code(recent - 2, 'release')),
    probe(recent - 1, 3, 'tool', 'What trace ID did the test report show for', code(recent - 1, 'trace')),
    probe(recent, 8, 'correction', 'Which team ended up responsible for', team(recent, true)),
    probe(recent, 5, 'code', 'How many milliseconds was the debounce interval in my snippet for', String(delay(recent))),
  ];
}

function sprint(i: number): Turn[] {
  const area = subjects[i], issue = issues[i % issues.length];
  const report = [
    'UI regression report for ' + area + '. Trace ID ' + code(i, 'trace') + '. Fixture ID ' + code(i, 'fixture') + '.',
    'Failing case: ' + issue + ' after returning from the detail screen.',
    ...['desktop', 'tablet', 'mobile', 'offline', 'slow link'].map((mode, k) =>
      mode + ': rendered ' + (10 + i + k) + ' rows, elapsed ' + (120 + 13 * i + k * 11) + ' ms. ' +
      (k === 1 ? 'Selection changed during navigation. Snapshot mismatch.' : 'No mismatch.')),
  ].join('\n');
  return [
    { prompt: 'Let’s work on ' + area + ' now. I’m seeing ' + issue + ' after navigating back. ' +
      'I’m assigning the review to ' + team(i) + ' and using release label ' + code(i, 'release') +
      '. What should we investigate first? Give me one practical suggestion.' },
    { prompt: ['What would that rule out?', 'Would that also explain what happens offline?', 'What would be a cheaper first check?'][i % 3] + ' One sentence please.' },
    { prompt: 'I just ran the ' + area + ' checks. Use the build_report tool to read the current run. Which environment failed? Just name it.', report, reportQuery: 'trace ID in the test report for ' + area },
    { prompt: ['Why might that environment behave differently?', 'How would you reproduce that without a device?', 'Can you turn that result into a short bug title?'][i % 3] + ' Keep it to one line.' },
    { prompt: 'Here is the current ' + area + ' handler. What happens if two calls overlap? Give a short code review.\n' +
      'const debounceMs = ' + delay(i) + ';\nasync function refresh(key) {\n  const rows = await load(key);\n  if (rows.length) render(rows);\n  setBusy(false);\n}\nconst onChange = debounce(refresh, debounceMs);' },
    { prompt: ['Show me the smallest fix in JavaScript. No dependencies.', 'How would you test the race deterministically?', 'Can we solve that with a request counter? Show a small example.'][i % 3] + ' Keep it under six lines.' },
    { prompt: 'One more requirement for ' + area + '. Keep the current selection on refresh and clear it only when the item disappears. ' +
      'Write a one-sentence acceptance criterion for that edge case.' },
    { prompt: 'Correction on ' + area + '. ' + team(i, true) + ' is taking over review from ' + team(i) +
      '. The release label stays as agreed. Draft a one-line handoff for the new team, without IDs.' },
    { prompt: ['What’s the biggest risk still open?', 'Would you ship this yet?', 'What should QA try first?'][i % 3] + ' Answer in one sentence.' },
    { prompt: 'Let’s wrap up ' + area + '. Give me a brief status update for a nontechnical colleague. Don’t imply we shipped or tested a fix.' },
  ];
}

export const workload = subjects.flatMap((_, i) => checkpoints.includes((i + 1) * 10) ? checks((i + 1) * 10) : sprint(i));

// A short live walkthrough. Expected values are computed locally and never included in the question.
export function walkthrough(): Turn[] {
  const followup = (source: number, question: string, answer: string) => ({
    source, prompt: question + ' Reply with only the exact value, without units or punctuation.', answer,
  });
  return [...sprint(0),
    followup(1, 'Which release label did I give calendar?', code(0, 'release')),
    followup(3, 'Which trace ID did the calendar build return?', code(0, 'trace')),
    followup(5, 'What debounce interval in milliseconds did I paste for calendar?', String(delay(0))),
    followup(8, 'Who owns the review of calendar now?', team(0, true)),
    followup(1, 'Who was the original calendar reviewer?', team(0))];
}
