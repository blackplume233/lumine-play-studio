import { randomUUID } from 'node:crypto';
import { EventType } from '@ag-ui/core';

export { EventType };

export function redact(value, secrets = []) {
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !/^(?:api[-_]?key|(?:remote[-_]?)?api[-_]?token|access[-_]?token|refresh[-_]?token|token|authorization|credential[s]?|password|secret)$/i.test(key))
      .map(([key, item]) => [key, typeof item === 'string' && ['image', 'after_image', 'blob'].includes(key) ? item : redact(item, secrets)]));
  }
  if (typeof value !== 'string') return value;
  return secrets.reduce((safe, secret) => secret.length >= 8 ? safe.replaceAll(secret, '[已脱敏]')
    : safe === secret ? '[已脱敏]' : safe, value)
    .replace(/\b(?:Bearer\s+[a-z0-9_.~+/=-]+|(?:sk|sk-ant|ghp|xox[baprs])[-_][A-Za-z0-9_-]{12,})\b/gi, '[已脱敏]')
    .replace(/(\b(?:api[_ -]?(?:key|token)|access[_ -]?token|refresh[_ -]?token|password|secret)\s*["']?\s*[=:]\s*["']?)[^\s"',;}]+/gi, '$1[已脱敏]');
}

export class AgentRun {
  #open;
  #toolParent;
  #emittedText = false;

  constructor(send, threadId, runId = randomUUID()) {
    this.threadId = threadId;
    this.runId = runId;
    this.send = (type, fields = {}) => send({ type, timestamp: Date.now(), metadata: { runId }, ...fields });
  }

  start() {
    this.send(EventType.RUN_STARTED, { runId: this.runId, threadId: this.threadId });
  }

  #endContent() {
    if (!this.#open) return;
    const { messageId, reasoning } = this.#open;
    if (reasoning) {
      this.send(EventType.REASONING_MESSAGE_END, { messageId });
      this.send(EventType.REASONING_END, { messageId });
    } else this.send(EventType.TEXT_MESSAGE_END, { messageId });
    this.#open = undefined;
  }

  delta(text, reasoning = false) {
    if (!text) return;
    if (this.#open?.reasoning !== reasoning) {
      this.#endContent();
      this.#toolParent = undefined;
      const messageId = randomUUID();
      this.#open = { messageId, reasoning };
      if (reasoning) {
        this.send(EventType.REASONING_START, { messageId });
        this.send(EventType.REASONING_MESSAGE_START, { messageId, role: 'reasoning' });
      } else this.send(EventType.TEXT_MESSAGE_START, { messageId, role: 'assistant' });
    }
    if (!reasoning) this.#emittedText = true;
    this.send(reasoning ? EventType.REASONING_MESSAGE_CONTENT : EventType.TEXT_MESSAGE_CONTENT, { messageId: this.#open.messageId, delta: redact(text) });
  }

  tool(id, name, args) {
    const parentMessageId = this.#open && !this.#open.reasoning ? this.#open.messageId : this.#toolParent;
    this.#endContent();
    this.#toolParent = parentMessageId || randomUUID();
    this.send(EventType.TOOL_CALL_START, { toolCallId: id, toolCallName: name, parentMessageId: this.#toolParent });
    this.send(EventType.TOOL_CALL_ARGS, { toolCallId: id, delta: JSON.stringify(redact(args)) });
    this.send(EventType.TOOL_CALL_END, { toolCallId: id });
  }

  toolResult(id, result) {
    this.send(EventType.TOOL_CALL_RESULT, { messageId: randomUUID(), toolCallId: id, role: 'tool', content: JSON.stringify(redact(result)) });
  }

  finish({ text, error, cancelled } = {}) {
    if (!this.#emittedText && text && !error && !cancelled) this.delta(text);
    this.#endContent();
    if (error) this.send(EventType.RUN_ERROR, { message: redact(error) });
    else this.send(EventType.RUN_FINISHED, { runId: this.runId, threadId: this.threadId, result: cancelled ? { cancelled } : undefined });
  }
}
