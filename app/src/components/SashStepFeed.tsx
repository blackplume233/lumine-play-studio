import { createContext, useContext, useMemo } from 'react';
import { actionsOf, formatTime } from '../lib/normalize';
import { modelThoughtsOf, sentReceiptCount, sessionMatches, stepsForTool, traceText } from '../lib/trace';
import type { TimelineItem } from '../lib/types';

export const ThreadTraceContext = createContext<{
  timeline: readonly TimelineItem[];
  stoppedMotors: ReadonlySet<string>;
  sessionId: string | null;
  onEvidence: (item: TimelineItem) => void;
} | null>(null);

export function SashStepFeed({ steps, pending, onEvidence }: {
  steps: readonly TimelineItem[];
  pending: boolean;
  onEvidence: (item: TimelineItem) => void;
}) {
  if (!steps.length && !pending) return null;
  return (
    <details className="sash-feed" data-testid="sash-step-feed">
      <summary>
        <span className={`dot ${pending ? 'pulse' : ''}`} aria-hidden="true" />
        <strong>SASH 执行步骤</strong>
        <span className="mono muted">{steps.length} 步{pending ? ' · 运行中' : ''}</span>
      </summary>
      {steps.length ? (
        <ol className="sash-steps">
          {steps.map((item) => {
            const { raw } = item;
            const thoughts = modelThoughtsOf(raw);
            const actions = actionsOf(raw);
            const slices = Array.isArray(raw.slices) ? raw.slices : [];
            const failure = traceText(raw.error);
            const send = slices.length || Array.isArray(raw.slices)
              ? `已发送 ${sentReceiptCount(slices)}/${slices.length}`
              : raw.input_sent === true ? '已发送键鼠' : raw.input_sent === false ? '零键鼠' : '回执未记录';
            return (
              <li key={item.id}>
                <button className="sash-step" type="button" onClick={() => onEvidence(item)}>
                  <span className="sash-step-head">
                    <strong>{typeof raw.step === 'number' ? `第 ${raw.step} 步` : '模型决策'}</strong>
                    <time className="mono muted">{formatTime(item.elapsed)}</time>
                    <span className="mono muted">{typeof item.latency_ms === 'number' ? `${Math.round(item.latency_ms)} ms · ` : ''}{send}</span>
                    <span className="sash-step-link" aria-hidden="true">↗</span>
                    <span className="sr-only">查看取证</span>
                  </span>
                  {thoughts.length ? <span className="sash-step-thought">{thoughts.join('\n\n')}</span> : null}
                  {actions.length ? (
                    <span className="sash-step-actions" aria-label="提议动作">
                      {actions.map((action) => (
                        <span className="scope-tag mono" key={action.index} title={`${action.label} · dx, dy, wheel · ${action.keys}`}>
                          {action.mouse}{action.keys !== '—' ? ` · ${action.keys}` : ''}
                        </span>
                      ))}
                    </span>
                  ) : null}
                  {failure ? <span className="trace-error">{failure}</span> : null}
                </button>
              </li>
            );
          })}
        </ol>
      ) : <p className="sash-step-empty muted">等待模型决策…</p>}
    </details>
  );
}

export function LiveSashStepFeed({ name, toolCallId, result, pending }: {
  name: string;
  toolCallId: string;
  result: Record<string, unknown>;
  pending: boolean;
}) {
  const trace = useContext(ThreadTraceContext);
  const requestId = traceText(result.request_id);
  const motorId = traceText(result.motor_id);
  const steps = useMemo(() => {
    const sessionId = trace?.sessionId;
    if (!trace || !sessionId) return [];
    const tool = trace.timeline.findLast((item) => item.kind === 'tool' && item.tool_call_id === toolCallId && sessionMatches(item, sessionId));
    return stepsForTool(trace.timeline, sessionId, {
      name, toolCallId, requestId: requestId || tool?.request_id, motorId: motorId || traceText(tool?.raw.motor_id), runId: traceText(tool?.raw.run_id),
    });
  }, [trace, name, toolCallId, requestId, motorId]);
  const runningMotorId = name === 'start_motor' && result.state === 'running' ? motorId || requestId : '';
  const motorRunning = Boolean(runningMotorId && trace && !trace.stoppedMotors.has(runningMotorId));
  return trace ? <SashStepFeed steps={steps} pending={pending || motorRunning} onEvidence={trace.onEvidence} /> : null;
}
