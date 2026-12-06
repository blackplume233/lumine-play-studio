import { Fragment, useMemo } from 'react';
import type { AgentState, TimelineItem } from '../lib/types';
import { callerLabel, isExternalCaller } from '../lib/normalize';
import { useStudioState } from '../lib/use-control';
import { Icon } from '../lib/icons';

interface ExternalReply {
  id: string;
  text: string;
  error?: string;
}

export interface ExternalTurn {
  runId: string;
  caller: string;
  prompt: string;
  replies: ExternalReply[];
  active: boolean;
}

function belongsToSession(raw: Record<string, unknown>, sessionId: string): boolean {
  const source = typeof raw.session_id === 'string' ? raw.session_id : undefined;
  return !source || source === sessionId;
}

/**
 * External CLI/MCP prompts are owned by the Control kernel, not by the local
 * assistant-ui thread. This view projects the journey the kernel already
 * records: `goal` supplies the prompt and `assistant_turn` supplies Pi's
 * answer, both keyed by run id. It never invokes a run or writes the timeline.
 *
 * The timeline keeps only its latest 256 rows, so a long run can evict the
 * goal before the final `assistant_turn`. When the current agent run still has
 * evidence in this session, the prompt and terminal status are seeded from
 * `state.agent`; the evidence check keeps a terminal agent record from another
 * session out of the view after a session switch.
 */
export function buildExternalTurns(
  timeline: readonly TimelineItem[],
  agent: AgentState,
  sessionId: string | null,
): ExternalTurn[] {
  if (!sessionId) return [];
  const turns = new Map<string, ExternalTurn>();
  const replies = new Map<string, ExternalReply[]>();
  const replyIds = new Map<string, Set<string>>();
  let agentHasEvidence = false;
  for (const item of timeline) {
    const raw = item.raw;
    if (!belongsToSession(raw, sessionId)) continue;
    const runId = typeof raw.run_id === 'string' ? raw.run_id : undefined;
    if (!runId) continue;
    if (agent.run_id === runId) agentHasEvidence = true;
    const caller = typeof raw.caller === 'string' ? raw.caller : item.caller;
    if (item.kind === 'goal') {
      if (!isExternalCaller(caller) && raw.resumed !== true) continue;
      const text = typeof raw.text === 'string' ? raw.text : item.summary;
      if (!text || turns.has(runId)) continue;
      turns.set(runId, { runId, caller: caller ?? 'ui', prompt: text, replies: [], active: false });
      continue;
    }
    if (item.kind !== 'assistant_turn') continue;
    const text = typeof raw.text === 'string' ? raw.text : '';
    const error = typeof raw.error === 'string' && raw.error ? raw.error : undefined;
    if (!text && !error) continue;
    const replyId = typeof raw.id === 'string' ? raw.id : item.id;
    let seen = replyIds.get(runId);
    if (!seen) {
      seen = new Set();
      replyIds.set(runId, seen);
    }
    if (seen.has(replyId)) continue;
    seen.add(replyId);
    let list = replies.get(runId);
    if (!list) {
      list = [];
      replies.set(runId, list);
    }
    list.push({ id: replyId, text, error });
  }
  const running = agent.status === 'running';
  if (agent.run_id && agent.goal && (isExternalCaller(agent.caller) || agent.resumed) && agentHasEvidence && !turns.has(agent.run_id)) {
    turns.set(agent.run_id, {
      runId: agent.run_id,
      caller: agent.caller ?? 'ui',
      prompt: agent.goal,
      replies: [],
      active: running,
    });
  }
  for (const [runId, list] of replies) {
    const turn = turns.get(runId);
    if (turn) turn.replies.push(...list);
  }
  const result = [...turns.values()];
  for (const turn of result) turn.active = running && agent.run_id === turn.runId;
  return result.slice(-8);
}

export function useExternalTurns(): ExternalTurn[] {
  const timeline = useStudioState((state) => state.timeline);
  const agent = useStudioState((state) => state.agent);
  const sessionId = useStudioState((state) => state.session_id);
  return useMemo(() => buildExternalTurns(timeline, agent, sessionId), [timeline, agent, sessionId]);
}

function statusPill(turn: ExternalTurn, agent: AgentState): { label: string; className: string } {
  const current = agent.run_id === turn.runId;
  if (turn.active) return { label: '规划中', className: 'pill-tag blue' };
  if (turn.replies.some((reply) => reply.error)) return { label: '请求失败', className: 'pill-tag red' };
  if (current && agent.status === 'error') return { label: '请求失败', className: 'pill-tag red' };
  if (current && agent.status === 'cancelled') return { label: '已中止', className: 'pill-tag grey' };
  return { label: '已结束', className: 'pill-tag grey' };
}

function currentError(turn: ExternalTurn, agent: AgentState): string | undefined {
  if (agent.run_id !== turn.runId || agent.status !== 'error') return undefined;
  if (turn.replies.some((reply) => reply.error)) return undefined;
  return agent.error;
}

export function ExternalTurns({ turns, agent }: { turns: readonly ExternalTurn[]; agent: AgentState }) {
  if (!turns.length) return null;
  return (
    <section className="external-turns" aria-label="外部 Pi 委托" data-testid="external-turns">
      {turns.map((turn) => {
        const pill = statusPill(turn, agent);
        const error = currentError(turn, agent);
        return (
          <div className="external-turn" key={turn.runId} data-testid="external-turn" data-run-id={turn.runId} data-caller={turn.caller}>
            <div className="external-turn-label" data-testid="external-turn-caller">
              <Icon name="external" size={12} />
              <span>{`外部委托 · ${callerLabel(turn.caller)}`}</span>
            </div>
            <div className="user-msg external-prompt" data-testid="external-turn-prompt">{turn.prompt}</div>
            <div className="agent-turn">
              <div className="turn-head">
                <span className="pi-orb sm" aria-hidden="true">π</span>
                <strong>Pi</strong>
                <span className={pill.className} data-testid="external-turn-status">{pill.label}</span>
              </div>
              {turn.replies.map((reply) => (
                <Fragment key={reply.id}>
                  {reply.text ? (
                    <div className="agent-text" style={{ whiteSpace: 'pre-wrap' }} data-testid="external-turn-reply">{reply.text}</div>
                  ) : null}
                  {reply.error ? (
                    <div className="message-error" role="alert">
                      <Icon name="alert" size={14} />
                      <span>{reply.error}</span>
                    </div>
                  ) : null}
                </Fragment>
              ))}
              {turn.active && !turn.replies.length ? (
                <div className="agent-text muted" data-testid="external-turn-pending">Pi 正在处理外部委托…</div>
              ) : null}
              {!turn.active && !turn.replies.length && !error ? (
                <div className="agent-text muted">Pi 已结束，没有返回文本。</div>
              ) : null}
              {error ? (
                <div className="message-error" role="alert">
                  <Icon name="alert" size={14} />
                  <span>{error}</span>
                </div>
              ) : null}
            </div>
          </div>
        );
      })}
    </section>
  );
}
