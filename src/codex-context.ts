import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { VIEW } from './core/memory.ts';
import { withView } from './core/messages.ts';
import { atomicWrite, logIdentity } from './store.ts';

interface Position {
  memory: object;
  count: number;
  session: string;
  leaf: string | null;
  settings: string;
  disk?: { file: string; allowance: number; directory: string; digest?: string };
}

type Snapshot = { body: AgentMessage[]; position: Position };

// Only replay complete, linear exchanges. Pi's canonical context handles all other cases.
function replayable(run: AgentMessage[]) {
  if (run[0]?.role !== 'user') return false;
  const pending = new Map<string, string>();
  for (const [i, message] of run.entries()) {
    if (message.role === 'assistant') {
      if (pending.size || message.stopReason !== 'toolUse') return false;
      for (const block of message.content) if (block.type === 'toolCall') {
        if (pending.has(block.id)) return false;
        pending.set(block.id, block.name);
      }
      if (!pending.size) return false;
    } else {
      if (message.role === 'toolResult') {
        if (message.isError || pending.get(message.toolCallId) !== message.toolName) return false;
        pending.delete(message.toolCallId);
      } else if (i || message.role !== 'user') return false;
      if (typeof message.content !== 'string' && message.content.some(b => b.type !== 'text')) return false;
    }
  }
  return !pending.size;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

// The trusted Pi run marker holds only this digest. Never parse a cache file before it matches.
function digest({ disk, leaf, session, count, settings }: Position, body: string) {
  if (!disk || !leaf) return;
  return hash(JSON.stringify([1, disk.directory, logIdentity(disk.directory), leaf, session, count, settings, body]));
}

export function byName(a: { name: string }, b: { name: string }) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** One bounded prefix per profile, outside its checkpoint history. */
export class CodexContext {
  private completed?: Snapshot;
  private prefix?: AgentMessage[];
  private sent?: { body: AgentMessage[]; length: number };
  private settings?: string;
  private expectedPrompt?: string;
  private prompt?: string;

  reset() {
    this.expectedPrompt = this.prompt = undefined;
    this.completed = this.prefix = this.sent = this.settings = undefined;
  }

  start(position?: Position, includePrevious = true) {
    const last = this.completed;
    this.reset();
    if (!position) return;
    this.settings = position.settings;
    const old = last?.position;
    if (includePrevious && old && old.leaf && old.leaf === position.leaf && old.session === position.session &&
        old.memory === position.memory && old.count === position.count && old.settings === position.settings)
      this.prefix = last.body;
    else if (!old && includePrevious && position.disk?.digest) {
      // Check the logs now, before context assembly appends the new user message.
      const { file, allowance } = position.disk;
      try {
        if (statSync(file).size > VIEW + allowance) return;
        const text = readFileSync(file, 'utf8');
        if (digest(position, text) !== position.disk.digest) return;
        const saved = JSON.parse(text);
        this.prefix = saved.body;
        this.expectedPrompt = saved.prompt;
      } catch { /* Missing or unreadable cache: use the current view. */ }
    }
  }

  request(canonical: AgentMessage[], run: AgentMessage[], passage: string, allowance: number) {
    // Pi emits system patches in the first run and after tool changes. The current head already includes them.
    const length = run.length;
    run = run.filter(m => m.role !== 'system');
    if (!this.settings || !replayable(run)) {
      this.reset();
      return canonical;
    }
    const [current, ...fresh] = canonical;
    let head = current;
    if (head.role === 'system') {
      if (head.toolsAdded) head = { ...head, toolsAdded: [...head.toolsAdded].sort(byName) };
      this.prompt = hash(JSON.stringify([head.content, head.sections, head.toolsAdded]));
    }
    if (this.expectedPrompt && this.prompt !== this.expectedPrompt) this.prefix = undefined;
    let body = fresh;
    if (this.prefix) {
      const next = [...this.prefix, ...(passage ? withView(run, passage) : run)];
      // Count serialized content including arguments and thinking signatures, excluding local tool details.
      const bytes = next.reduce((n, m) => n + Buffer.byteLength(JSON.stringify([m.role, 'content' in m ? m.content : m])), 0);
      if (bytes <= VIEW + allowance) body = next;
      else this.prefix = undefined;
    }
    this.sent = { body, length };
    return [head, ...body];
  }

  finish(position: Position | undefined, run: AgentMessage[]) {
    const { sent, settings, prompt } = this;
    this.reset();
    const answer = run.at(-1);
    if (!position || position.settings !== settings || !sent || run.length !== sent.length + 1 ||
        answer?.role !== 'assistant' || answer.stopReason !== 'stop' ||
        answer.content.some(b => b.type === 'toolCall') || !answer.content.some(b => b.type === 'text' && b.text.trim())) return;
    const body = sent.body.map(m => m.role === 'toolResult' ? { ...m, details: undefined } : m);
    this.completed = { body: [...body, answer], position };
    if (!position.disk || !prompt) return;
    try {
      const text = JSON.stringify({ prompt, body: this.completed.body });
      if (Buffer.byteLength(text) > VIEW + position.disk.allowance) return;
      const key = digest(position, text);
      if (key) atomicWrite(position.disk.file, text);
      return key;
    } catch { /* The session remains usable without a restart cache. */ }
  }
}
