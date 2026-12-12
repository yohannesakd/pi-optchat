import type { Task } from './project-work.ts';

// Calendar age is measured in user turns. An adapter's null exception is in its own request.
export function sources(row: Task & { turn: number }) {
  const turn = row.source!;
  return row.rule ? { equality: turn - 1, event: turn, cutoff: turn + 3, missing: row.port ? row.turn : turn }
    : { answer: turn };
}

// The view and passage can be attached to a previous user message or to the current one.
export function evidenceParts(body: string) {
  const end = body.indexOf('</chat>');
  const tail = body.slice(end + 7);
  const excerpts: string[] = [];
  const conversation = tail.replace(/\[Historical search excerpt,[^\n]*\]\n[^\n]+(?:\n\d+ [^\n]+)?/g, match => {
    excerpts.push(match);
    return '';
  });
  return { view: body.slice(0, end), conversation, excerpt: excerpts.join('\n') };
}
