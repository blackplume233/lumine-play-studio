import { useEffect, useRef, useState } from 'react';
import type { TimelineItem } from '../lib/types';
import { actionSummaryOf, actionsOf, callerLabel, formatTime, isRecordValue, rawOutputOf, slicesOf, waterfallOf } from '../lib/normalize';
import { brainThinkingOf, durationMsOf, frameRef, isSashStep, modelThoughtsOf, preferFrame, sentReceiptCount, type FrameRef } from '../lib/trace';
import { useControlClient, useStudioState } from '../lib/use-control';
import { Icon } from '../lib/icons';

interface InspectorProps {
  item: TimelineItem | null;
  sessionId: string | null;
  onClose: () => void;
}

function tokenized(text: string) {
  const pattern = /(<\|thought_start\|>[\s\S]*?<\|thought_end\|>|<\|action_start\|>[\s\S]*?<\|action_end\|>)/g;
  const pieces = text.split(pattern);
  return pieces.map((piece, index) => {
    if (piece.startsWith('<|thought_start|>')) return <span key={index} className="tok-thought">{piece}</span>;
    if (piece.startsWith('<|action_start|>')) return <span key={index} className="tok-action">{piece}</span>;
    return <span key={index} className="tok-plain">{piece}</span>;
  });
}

function sendLabel(record: Record<string, unknown>): string {
  if (typeof record.send_status === 'string' && record.send_status) return record.send_status;
  const slices = Array.isArray(record.slices) ? record.slices : [];
  if (slices.length) {
    return `SendInput ${sentReceiptCount(slices)}/${slices.length}`;
  }
  if (typeof record.input_sent === 'boolean') return record.input_sent ? 'SendInput 已发送' : '零键鼠';
  return '—';
}

const EMPTY: Record<string, unknown> = {};
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';

function framesOf(item: TimelineItem | null, decision: Record<string, unknown> | null) {
  const raw = item?.raw ?? EMPTY;
  const before = frameRef(raw, 'before');
  const input = preferFrame(frameRef(raw), frameRef(item ? { frame_id: item.frame_id, frame_url: item.frame_url } : EMPTY));
  const after = preferFrame(frameRef(raw, 'after'), frameRef(item ? { after_frame_id: item.after_frame_id, after_frame_url: item.after_frame_url } : EMPTY, 'after'));
  if (item?.kind === 'tool_result' && raw.name === 'execute_subgoal') {
    return { input: preferFrame(before, frameRef(decision ?? EMPTY)), after: preferFrame(after, preferFrame(frameRef(decision ?? EMPTY, 'after'), input)) };
  }
  return {
    input: preferFrame(before, preferFrame(input, frameRef(decision ?? EMPTY))),
    after: preferFrame(after, frameRef(decision ?? EMPTY, 'after')),
  };
}

function EvidenceFrame({ label, frame, url }: { label: string; frame: FrameRef; url: string }) {
  const [failed, setFailed] = useState('');
  return (
    <div className="insp-frame-evidence">
      <h4>{label}{frame.id !== undefined ? ` · #F-${frame.id}` : ''}</h4>
      {url && failed !== url ? <img className="insp-frame" src={url} alt={label} onError={() => setFailed(url)} /> : <div className="insp-frame empty">无可用帧</div>}
    </div>
  );
}

export function Inspector({ item, sessionId, onClose }: InspectorProps) {
  const client = useControlClient();
  const currentSession = useStudioState((state) => state.session_id);
  const dialog = useRef<HTMLDialogElement>(null);
  const [loaded, setLoaded] = useState<{ item: TimelineItem; session: string; decision: Record<string, unknown> | null; input: string; after: string; error: string } | null>(null);
  const event = item?.raw ?? EMPTY;
  const session = text(event.session_id) || text(event.submission_session_id) || sessionId || currentSession;
  const evidence = loaded?.item === item && loaded.session === session ? loaded : null;
  const requestId = item?.request_id ?? text(event.request_id);
  const isStep = Boolean(item && isSashStep(item));
  const step = isStep && typeof event.step === 'number' && Number.isInteger(event.step) && event.step > 0 ? event.step : undefined;
  const needsDecision = Boolean(requestId && (step !== undefined || ((item?.kind === 'decision'
    || (item?.kind === 'tool_result' && event.name === 'execute_subgoal')) && !rawOutputOf(event))));

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (item && !node.open) node.showModal();
    if (!item && node.open) node.close();
  }, [item]);

  useEffect(() => {
    if (!item || !session) return;
    let active = true;
    const loadFrame = async (frame: FrameRef) => {
      if (frame.url || frame.id === undefined) return '';
      const image = await client.rpc<{ blob?: string; url?: string; mimeType?: string }>('session_frame', { session_id: session, frame_id: String(frame.id) }, { timeoutMs: 20_000 });
      if (image.url) return client.mediaUrl(image.url);
      return image.blob ? `data:${image.mimeType ?? 'image/jpeg'};base64,${image.blob}` : '';
    };
    const load = async () => {
      let decision: Record<string, unknown> | null = null;
      let failure = '';
      try {
        if (needsDecision) {
          decision = await client.rpc<Record<string, unknown>>('get_decision_evidence', {
            session_id: session, request_id: requestId, ...(step !== undefined && { step }),
          }, { timeoutMs: 45_000 });
        }
      } catch (error) {
        failure = error instanceof Error ? error.message : '读取决策取证失败';
      }
      if (!active) return;
      const frames = framesOf(item, decision);
      const [input, after] = await Promise.allSettled([loadFrame(frames.input), loadFrame(frames.after)]);
      if (active) setLoaded({ item, session, decision, input: input.status === 'fulfilled' ? input.value : '', after: after.status === 'fulfilled' ? after.value : '', error: failure });
    };
    void load();
    return () => { active = false; };
  }, [item, session, client, needsDecision, requestId, step]);

  const decision = evidence?.decision ?? null;
  const record = decision ? { ...decision, ...event } : event;
  const frames = framesOf(item, decision);
  const inputUrl = frames.input.url ? client.mediaUrl(frames.input.url) : evidence?.input ?? '';
  const afterUrl = frames.after.url ? client.mediaUrl(frames.after.url) : evidence?.after ?? '';
  const isDecision = item?.kind === 'decision' || Boolean(decision) || (item?.kind === 'tool_result' && event.name === 'execute_subgoal');
  const stepOutput = rawOutputOf(event);
  const exactOutput = step !== undefined ? rawOutputOf(decision ?? EMPTY) : '';
  const output = exactOutput || stepOutput || rawOutputOf(record);
  const actionRecord = Array.isArray(event.actions) ? event : decision && Array.isArray(decision.actions) ? decision : record;
  const actions = actionsOf(actionRecord);
  const receiptRecord = Array.isArray(event.slices) ? event
    : isStep && !Array.isArray(event.actions) && decision ? decision : record;
  const slices = slicesOf(receiptRecord);
  const diagnostic = event.diagnostic === true || decision?.diagnostic === true || actionRecord.diagnostic === true;
  const actionSummary = actions.length ? actionSummaryOf({ ...receiptRecord, actions: actionRecord.actions, diagnostic }) : null;
  const waterfall = waterfallOf(receiptRecord);
  const instruction = text(record.instruction) || (isRecordValue(event.args) ? text(event.args.instruction) : '');
  const prompt = text(record.prompt) || text(record.system_prompt);
  const utterance = item?.kind === 'thinking' || item?.kind === 'thinking_delta' ? '' : text(event.text);
  const turnError = item?.kind === 'assistant_turn' ? text(event.error) : '';
  const thinking = item ? brainThinkingOf(item) : '';
  const thoughts = modelThoughtsOf(record);
  const cursor = Array.isArray(record.cursor_frame) && record.cursor_frame.length === 2
    && record.cursor_frame.every((value) => typeof value === 'number' && Number.isFinite(value)) ? record.cursor_frame : null;
  const duration = durationMsOf(record);
  const latency = item?.latency_ms ?? (typeof record.request_ms === 'number' ? record.request_ms : null);
  const actionSliceMs = typeof record.action_slice_ms === 'number' ? record.action_slice_ms : 33;
  const caller = callerLabel(item?.caller ?? (text(event.caller) || undefined));
  const isAudit = item?.kind === 'external_op' || item?.kind === 'call' || event.type === 'external_op' || event.type === 'call' || typeof event.operation === 'string';
  const id = item?.request_id ?? item?.id ?? '—';
  const hasFrame = isDecision || frames.input.id !== undefined || frames.after.id !== undefined || Boolean(inputUrl || afterUrl);
  const afterLabel = '执行后帧';
  const loading = Boolean(item && session && !evidence && (needsDecision || (frames.input.id !== undefined && !inputUrl) || (frames.after.id !== undefined && !afterUrl)));

  return (
    <dialog
      className="inspector"
      id="inspector"
      ref={dialog}
      aria-labelledby="insp-title"
      data-testid="evidence-sheet"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <header className="insp-head">
        <div className="insp-head-left">
          <span className={`ev-id ${item?.lane ?? ''}`} title={id}>{id.slice(0, 14)}</span>
          <div>
            <h3 id="insp-title">{item?.title ?? '取证详情'}</h3>
            <small className="mono muted">
              {[caller, item ? formatTime(item.elapsed) : '', session ? `会话 ${session.slice(0, 8)}` : ''].filter(Boolean).join(' · ')}
            </small>
          </div>
        </div>
        <button type="button" className="btn" onClick={onClose} data-testid="evidence-close">完成</button>
      </header>
      <div className="insp-body">
        {loading ? <div className="evidence-loading" role="status">正在读取取证…</div> : null}
        {evidence?.error ? <div className="notice warn" role="status"><Icon name="alert" size={14} /><span>{evidence.error}</span></div> : null}
        {hasFrame ? (
          <div className="insp-frame-set">
            {isDecision || inputUrl || frames.input.id !== undefined ? <EvidenceFrame label={isDecision ? '输入帧' : '观察帧'} frame={frames.input} url={inputUrl} /> : null}
            {(isDecision && !isStep) || afterUrl || frames.after.id !== undefined ? <EvidenceFrame label={afterLabel} frame={frames.after} url={afterUrl} /> : null}
          </div>
        ) : null}

        {isDecision || isAudit || instruction || cursor || item?.kind === 'tool_result' ? (
          <div className="insp-section">
            <h4>{isAudit ? '调用审计' : '执行记录'}</h4>
            <div className="kv-list">
              {caller ? <div className="kv-tile"><small>来源</small><strong>{caller}</strong></div> : null}
              {typeof event.operation === 'string' ? <div className="kv-tile"><small>操作</small><strong>{event.operation}</strong></div> : null}
              {typeof record.status === 'string' ? <div className="kv-tile"><small>状态</small><strong>{record.status}</strong></div> : null}
              {typeof record.step === 'number' ? <div className="kv-tile"><small>当前步</small><strong>{record.step}</strong></div> : null}
              {typeof record.steps_executed === 'number' ? <div className="kv-tile"><small>执行步数</small><strong>{record.steps_executed}</strong></div> : null}
              {typeof record.stop_reason === 'string' ? <div className="kv-tile"><small>停止原因</small><strong>{record.stop_reason}</strong></div> : null}
              {duration !== undefined ? <div className="kv-tile"><small>耗时</small><strong>{Math.round(duration)} ms</strong></div> : null}
              {latency !== null && (step !== undefined || duration === undefined) ? <div className="kv-tile"><small>模型请求</small><strong>{Math.round(latency)} ms</strong></div> : null}
              {cursor ? <div className="kv-tile"><small>帧内光标 (x, y)</small><strong data-testid="inspector-cursor">{cursor.join(', ')}</strong></div> : null}
              {isDecision ? (
                <div className="kv-tile">
                  <small>{actions.length ? 'Action 输出' : '键鼠发送'}</small>
                  <strong data-testid={actions.length ? 'inspector-action-summary' : undefined}>
                    {actions.length ? actionSummary?.label ?? `${actions.length} 项` : sendLabel(receiptRecord)}
                  </strong>
                </div>
              ) : null}
              {instruction ? <div className="kv-tile" style={{ gridColumn: '1 / -1' }}><small>指令</small><strong style={{ whiteSpace: 'pre-wrap' }}>{instruction}</strong></div> : null}
            </div>
            {text(record.error) ? <p className="notice warn">{text(record.error)}</p> : null}
          </div>
        ) : null}
        {prompt ? (
          <details className="insp-section">
            <summary>模型提示词</summary>
            <pre className="code-block">{prompt}</pre>
          </details>
        ) : null}

        {utterance || turnError || thinking || thoughts.length > 0 || text(event.message) ? (
          <div className="insp-section">
            {utterance || text(event.message) ? <><h4>{item?.kind === 'assistant_turn' ? 'Pi 回复' : '消息'}</h4><p style={{ whiteSpace: 'pre-wrap' }}>{utterance || text(event.message)}</p></> : null}
            {turnError ? <p className="notice error">{turnError}</p> : null}
            {thinking ? <><h4>大脑思考</h4><p style={{ whiteSpace: 'pre-wrap' }}>{thinking}</p></> : null}
            {thoughts.length ? <><h4>小模型思考</h4><p style={{ whiteSpace: 'pre-wrap' }}>{thoughts.join('\n\n')}</p></> : null}
          </div>
        ) : null}

        {output ? (
          <div className="insp-section">
            <h4>{isStep && !stepOutput && !exactOutput ? '子目标最后一次模型输出' : '原始模型输出'}</h4>
            <pre className="code-block">{tokenized(output)}</pre>
          </div>
        ) : null}

        {actions.length ? (
        <div className="insp-section" data-testid="action-proposals">
          <h4>
            Action 输出 · {actions.length} × {actionSliceMs} ms
            {diagnostic ? ' · 诊断未发送' : slices.length < actions.length ? ` · 实际回执 ${slices.length}/${actions.length}` : ''}
          </h4>
            <div className="table-scroll">
              <table className="slice-table" data-testid="action-table">
                <thead>
                  <tr><th>切片</th><th>提议鼠标 (dx, dy, wheel)</th><th>提议按键</th></tr>
                </thead>
                <tbody>
                  {actions.map((action) => (
                    <tr key={action.index}>
                      <td>{action.label}</td>
                      <td>{action.mouse}</td>
                      <td>{action.keys}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {diagnostic ? <p className="muted" data-testid="action-diagnostic">诊断模式：模型提出 {actions.length} 条动作，实际发送 0 条。</p>
              : slices.length < actions.length ? <p className="muted" data-testid="action-partial">实际回执 {slices.length}/{actions.length}，其余提议未执行。</p> : null}
        </div>
        ) : null}

        {slices.length ? (
        <div className="insp-section" data-testid="slice-receipts">
          <h4>实际执行回执 · {slices.length} 条</h4>
            <div className="table-scroll">
              <table className="slice-table" data-testid="slice-table">
                <thead>
                  <tr><th>切片</th><th>鼠标 (dx, dy, wheel)</th><th>保持按键</th><th>SendInput 状态</th></tr>
                </thead>
                <tbody>
                  {slices.map((slice) => (
                    <tr key={slice.index}>
                      <td>{slice.label}</td>
                      <td>{slice.mouse}</td>
                      <td>{slice.keys}</td>
                      <td>{slice.status || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
        </div>
        ) : actions.length ? (
        <div className="insp-section" data-testid="slice-receipts-empty">
          <h4>实际执行回执 · 0 条</h4>
          <p className="muted">{diagnostic ? '诊断零输入，Windows 未收到任何动作。' : 'Windows 未返回任何动作回执。'}</p>
        </div>
        ) : null}

        {waterfall.length ? (
        <div className="insp-section">
          <h4>分阶段耗时</h4>
            <div className="waterfall">
              {waterfall.map((row) => (
                <div className="wf-row" key={row.name}>
                  <span className="muted">{row.name}</span>
                  <div className="wf-track"><div className={`wf-fill ${row.tone}`} style={{ width: `${Math.min(100, Math.max(0, row.percent))}%` }} /></div>
                  <span className="mono" style={{ textAlign: 'right' }}>{Math.round(row.ms)} ms</span>
                </div>
              ))}
            </div>
        </div>
        ) : null}

        {item ? (
          <details className="insp-section" open={isAudit || undefined}>
            <summary>事件记录</summary>
            <pre className="code-block">{JSON.stringify(event, null, 2)}</pre>
          </details>
        ) : null}
      </div>
    </dialog>
  );
}
