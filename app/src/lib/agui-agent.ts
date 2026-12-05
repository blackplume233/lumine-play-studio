import { AbstractAgent, type RunAgentInput } from '@ag-ui/client';
import type { BaseEvent, Message } from '@ag-ui/core';
import { Observable } from 'rxjs';
import type { ControlClient } from './control';
import type { AguiEvent } from './types';

function lastUserText(messages: readonly Message[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'user') continue;
    if (typeof message.content === 'string') return message.content.trim();
    if (Array.isArray(message.content)) {
      return message.content
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n')
        .trim();
    }
  }
  return '';
}

function runIdOf(event: AguiEvent): string | undefined {
  if (typeof event.runId === 'string' && event.runId) return event.runId;
  const metadata = event.metadata;
  return metadata && typeof metadata.runId === 'string' ? metadata.runId : undefined;
}

/**
 * Bridges the Lumine control WebSocket to the AG-UI runtime.
 *
 * A run is opened on the control service with the AG-UI run id, so the same
 * id can be used to subscribe before the HTTP call returns. State events are
 * deliberately left to the studio store; only the agent's own transcript
 * events reach assistant-ui.
 */
export class LumineAgent extends AbstractAgent {
  readonly #client: ControlClient;
  #activeRunId: string | undefined;

  constructor(client: ControlClient, threadId: string) {
    super({ agentId: 'lumine-play-studio', description: 'Lumine Play Studio Pi 规划器', threadId });
    this.#client = client;
  }

  override abortRun(): void {
    const runId = this.#activeRunId;
    super.abortRun();
    if (runId) {
      this.#activeRunId = undefined;
      this.#client.abortRun(runId);
    }
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    const client = this.#client;
    const runId = input.runId || crypto.randomUUID();
    const threadId = input.threadId || this.threadId;
    const text = lastUserText(input.messages);
    this.#activeRunId = runId;

    return new Observable<BaseEvent>((subscriber) => {
      let finished = false;
      let completed = false;
      let detach = (): void => undefined;
      let targetRunId = runId;

      const complete = (event?: BaseEvent): void => {
        if (finished) return;
        finished = true;
        completed = true;
        if (this.#activeRunId === targetRunId) this.#activeRunId = undefined;
        if (event) subscriber.next(event);
        subscriber.complete();
      };

      const forward = (event: AguiEvent): void => {
        if (finished) return;
        if (event.type === 'RUN_STARTED') return;
        if (event.type === 'STATE_SNAPSHOT' || event.type === 'STATE_DELTA') return;
        subscriber.next(event as BaseEvent);
        if (event.type === 'RUN_FINISHED' || event.type === 'RUN_ERROR') complete();
      };

      const attach = (): void => {
        detach();
        detach = client.subscribeRun(targetRunId, forward);
      };

      subscriber.next({
        type: 'RUN_STARTED',
        threadId,
        runId,
        timestamp: Date.now(),
      } as BaseEvent);

      if (!text) {
        complete({ type: 'RUN_ERROR', message: '请输入目标或指令。', code: 'empty_message' } as BaseEvent);
        return () => undefined;
      }

      attach();

      void (async () => {
        try {
          await client.ensureOnline();
          const result = await client.rpc<{ run_id?: string; thread_id?: string }>(
            'delegate_goal',
            { text, run_id: runId, thread_id: threadId },
            { timeoutMs: 30_000 },
          );
          const returned = result?.run_id;
          if (returned && returned !== targetRunId) {
            targetRunId = returned;
            if (this.#activeRunId === runId) this.#activeRunId = returned;
            attach();
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          complete({ type: 'RUN_ERROR', message, code: 'delegate_failed' } as BaseEvent);
        }
      })();

      return () => {
        finished = true;
        detach();
        if (!completed) {
          client.abortRun(targetRunId);
          if (this.#activeRunId === targetRunId) this.#activeRunId = undefined;
        }
      };
    });
  }
}

export function agentRunId(event: AguiEvent): string | undefined {
  return runIdOf(event);
}
