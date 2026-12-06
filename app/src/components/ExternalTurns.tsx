import type { TimelineItem } from '../lib/types';
import { callerLabel, formatTime } from '../lib/normalize';
import { useMediaUrl } from '../lib/use-control';
import { Icon } from '../lib/icons';
import {
  archiveFrameUrl, brainThinkingOf, durationMsOf, frameRef, isIntermediateTurn, isSashTool,
  preferFrame, traceText, type ExternalTurn, type TraceTool,
} from '../lib/trace';
import { SashStepFeed } from './SashStepFeed';

function ErrorNotice({ message }: { message: string }) {
  return <div className="message-error" role="alert"><Icon name="alert" size={14} /><span>{message}</span></div>;
}

function statusPill(turn: ExternalTurn) {
  if (turn.active) return { label: '规划中', tone: 'blue' };
  if (turn.failed) return { label: '请求失败', tone: 'red' };
  if (turn.cancelled) return { label: '已中止', tone: 'grey' };
  return { label: '已结束', tone: 'grey' };
}

function ExternalToolCard({ tool, sessionId, active, onEvidence }: {
  tool: TraceTool;
  sessionId: string | null;
  active: boolean;
  onEvidence: (item: TimelineItem) => void;
}) {
  const mediaUrl = useMediaUrl();
  const { call, result, steps } = tool;
  const raw = result?.raw ?? {};
  const name = traceText(raw.name) || traceText(call?.raw.name) || '工具';
  const error = traceText(raw.error);
  const failed = Boolean(error || raw.status === 'error' || raw.ok === false);
  const pending = !result && active;
  const status = failed ? '失败' : result ? name === 'start_motor' ? '已启动' : '已完成' : pending ? '运行中' : '无回执';
  const tone = failed ? 'red' : result ? 'green' : pending ? 'cyan' : 'grey';
  const duration = durationMsOf(raw) ?? (call && result ? Math.max(0, (result.elapsed - call.elapsed) * 1000) : undefined);
  const before = frameRef(raw, 'before');
  const after = preferFrame(frameRef(raw, 'after'), frameRef(raw));
  const frames = [
    { label: '输入帧', url: archiveFrameUrl(before, sessionId) },
    { label: name === 'observe_game' || name === 'wait_and_observe' ? '观察帧' : '结果帧', url: archiveFrameUrl(after, sessionId) },
  ].filter((frame, index, all) => frame.url && (index === 0 || all[0]?.url !== frame.url));
  const stepsExecuted = typeof raw.steps_executed === 'number' ? `执行 ${raw.steps_executed} 步` : '';
  const args = call?.raw.args ?? raw.args;
  return (
    <div className={`tool-card ${failed ? 'error' : ''}`} data-testid="external-tool-card" data-tool-name={name}>
      <div className="tool-head">
        <span className="tool-name">{name}</span>
        <span className={`pill-tag ${tone}`}>{status}</span>
        <span className="tool-meta">{duration !== undefined ? `${Math.round(duration)} ms · ` : ''}{formatTime(tool.item.elapsed)}</span>
      </div>
      {args !== undefined || result ? (
        <div className="trace-tool-body">
          {args !== undefined ? (
            <details className="trace-tool-args">
              <summary>调用参数{call?.summary ? ` · ${call.summary}` : ''}</summary>
              <pre className="code-block">{typeof args === 'string' ? args : JSON.stringify(args, null, 2)}</pre>
            </details>
          ) : null}
          {result ? (
            <div className="trace-tool-result">
              <span>{error || result.summary}</span>
              {stepsExecuted ? <span className="mono muted">{stepsExecuted}</span> : null}
              <button type="button" className="btn-xs" onClick={() => onEvidence(result)}>取证详情 ↗</button>
            </div>
          ) : null}
          {result && frames.length ? (
            <div className="trace-tool-frames">
              {frames.map((frame) => (
                <button type="button" key={frame.url} onClick={() => onEvidence(result)} aria-label={`查看${frame.label}取证`}>
                  <img className="tool-thumb" src={mediaUrl(frame.url)} alt={frame.label} loading="lazy" />
                  <span>{frame.label}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {isSashTool(name) ? <SashStepFeed steps={steps} pending={pending || tool.motorRunning} onEvidence={onEvidence} /> : null}
    </div>
  );
}

function ExternalEvent({ item, onEvidence }: { item: TimelineItem; onEvidence: (item: TimelineItem) => void }) {
  const thinking = brainThinkingOf(item);
  const intermediate = isIntermediateTurn(item);
  const reply = item.kind === 'assistant_turn' ? traceText(item.raw.text) : '';
  const error = item.kind === 'assistant_turn' ? traceText(item.raw.error) : '';
  if (item.kind === 'assistant_turn' || thinking) {
    return (
      <>
        {thinking || (intermediate && reply) ? (
          <details className="thinking-box">
            <summary>
              <span className="dot" aria-hidden="true" />
              <span>{thinking ? '大脑思考' : '阶段回复'}</span>
              <time className="mono muted">{formatTime(item.elapsed)}</time>
              <span className="chev" aria-hidden="true">▾</span>
            </summary>
            <div className="thinking-body">
              {thinking ? <p>{thinking}</p> : null}
              {intermediate && reply ? <p>{reply}</p> : null}
            </div>
          </details>
        ) : null}
        {reply && !intermediate ? <div className="agent-text trace-reply" data-testid="external-turn-reply">{reply}</div> : null}
        {error ? <ErrorNotice message={error} /> : null}
        {!thinking && !reply && !error ? (
          <div className="trace-event muted">{item.title}{intermediate ? ' · 已发起工具调用' : ''}</div>
        ) : null}
      </>
    );
  }
  return (
    <button type="button" className="trace-event" onClick={() => onEvidence(item)}>
      <time className="mono muted">{formatTime(item.elapsed)}</time>
      <strong>{item.title}</strong>
      {item.summary && item.summary !== item.title ? <span className="muted">{item.summary}</span> : null}
      <span aria-hidden="true">↗</span>
    </button>
  );
}

export function ExternalTurns({ turns, sessionId, onEvidence }: {
  turns: readonly ExternalTurn[];
  sessionId: string | null;
  onEvidence: (item: TimelineItem) => void;
}) {
  if (!turns.length) return null;
  return (
    <section className="external-turns" aria-label="外部 Pi 委托" data-testid="external-turns">
      {turns.map((turn) => {
        const pill = statusPill(turn);
        const hasErrorRecord = turn.records.some(({ item }) => item.kind === 'assistant_turn' && item.raw.error === turn.error);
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
                <span className={`pill-tag ${pill.tone}`} data-testid="external-turn-status">{pill.label}</span>
              </div>
              {turn.records.map((record) => record.kind === 'tool'
                ? <ExternalToolCard key={record.item.id} tool={record} sessionId={sessionId} active={turn.active} onEvidence={onEvidence} />
                : <ExternalEvent key={record.item.id} item={record.item} onEvidence={onEvidence} />)}
              {turn.active && !turn.records.length ? <div className="agent-text muted" data-testid="external-turn-pending">Pi 正在处理外部委托…</div> : null}
              {turn.error && !hasErrorRecord ? <ErrorNotice message={turn.error} /> : null}
            </div>
          </div>
        );
      })}
    </section>
  );
}
