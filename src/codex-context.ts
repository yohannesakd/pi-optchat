import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { VIEW } from './core/memory.ts';
import { withView } from './core/messages.ts';

interface Position {
  memory: object;
  count: number;
  session: string;
  leaf: string | null;
  settings: string;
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

/** One in-process prefix per Pi window. The durable log never contains injected passages. */
export class CodexContext {
  private completed?: Snapshot;
  private prefix?: AgentMessage[];
  private sent?: { body: AgentMessage[]; length: number };
  private settings?: string;

  reset() {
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
  }

  request(canonical: AgentMessage[], run: AgentMessage[], passage: string, allowance: number) {
    if (!this.settings || !replayable(run)) {
      this.reset();
      return canonical;
    }
    const [head, ...fresh] = canonical;
    let body = fresh;
    if (this.prefix) {
      const next = [...this.prefix, ...(passage ? withView(run, passage) : run)];
      // Count serialized content including arguments and thinking signatures, excluding local tool details.
      const bytes = next.reduce((n, m) => n + Buffer.byteLength(JSON.stringify([m.role, 'content' in m ? m.content : m])), 0);
      if (bytes <= VIEW + allowance) body = next;
      else this.prefix = undefined;
    }
    this.sent = { body, length: run.length };
    return [head, ...body];
  }

  finish(position: Position | undefined, run: AgentMessage[]) {
    const { sent, settings } = this;
    this.reset();
    const answer = run.at(-1);
    if (!position || position.settings !== settings || !sent || run.length !== sent.length + 1 ||
        answer?.role !== 'assistant' || answer.stopReason !== 'stop' ||
        answer.content.some(b => b.type === 'toolCall') || !answer.content.some(b => b.type === 'text' && b.text.trim())) return;
    const body = sent.body.map(m => m.role === 'toolResult' ? { ...m, details: undefined } : m);
    this.completed = { body: [...body, answer], position };
  }
}
