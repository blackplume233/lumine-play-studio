import { useEffect, useRef, useState } from 'react';
import type { TimelineItem } from '../lib/types';
import { formatTime, rawOutputOf, slicesOf, waterfallOf } from '../lib/normalize';
import { useControlClient, useMediaUrl, useStudioState } from '../lib/use-control';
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
  if (typeof record.input_sent === 'boolean') return record.input_sent ? 'SendInput 已发送' : '零键鼠';
  const slices = Array.isArray(record.slices) ? record.slices : [];
  if (slices.length) {
    const sent = slices.reduce((count, slice) => count + (slice && typeof slice === 'object' && (slice as { input_sent?: boolean }).input_sent ? 1 : 0), 0);
    return `SendInput ${sent}/${slices.length}`;
  }
  return '—';
}

export function Inspector({ item, sessionId, onClose }: InspectorProps) {
  const client = useControlClient();
  const mediaUrl = useMediaUrl();
  const currentSession = useStudioState((state) => state.session_id);
  const dialog = useRef<HTMLDialogElement>(null);
  const [evidence, setEvidence] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [frame, setFrame] = useState<string>('');

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (item && !node.open) node.showModal();
    if (!item && node.open) node.close();
  }, [item]);

  useEffect(() => {
    setEvidence(null);
    setError(null);
    setFrame('');
    if (!item) return;
    const sid = sessionId ?? currentSession;
    if (!sid) return;
    let active = true;
    const requestId = item.request_id ?? (typeof item.raw.request_id === 'string' ? item.raw.request_id : undefined);
    const frameUrl = item.frame_url ?? (typeof item.raw.frame_url === 'string' ? item.raw.frame_url : null);
    if (frameUrl) setFrame(mediaUrl(frameUrl));
    const load = async () => {
      setLoading(true);
      try {
        if (requestId) {
          const decision = await client.rpc<Record<string, unknown>>('get_decision_evidence', { session_id: sid, request_id: requestId }, { timeoutMs: 45_000 });
          if (!active) return;
          setEvidence(decision);
          const url = typeof decision.frame_url === 'string' ? decision.frame_url : '';
          if (url) setFrame(mediaUrl(url));
          else if (decision.frame_id !== undefined) {
            try {
              const image = await client.rpc<{ blob?: string; url?: string; mimeType?: string }>('session_frame', { session_id: sid, frame_id: String(decision.frame_id) }, { timeoutMs: 20_000 });
              if (active) setFrame(image.blob ? `data:${image.mimeType ?? 'image/jpeg'};base64,${image.blob}` : mediaUrl(image.url ?? ''));
            } catch {
              /* The decision can still be inspected without the frame. */
            }
          }
        } else if (item.frame_id !== undefined) {
          const image = await client.rpc<{ blob?: string; url?: string; mimeType?: string }>('session_frame', { session_id: sid, frame_id: String(item.frame_id) }, { timeoutMs: 20_000 });
          if (!active) return;
          if (image.blob) setFrame(`data:${image.mimeType ?? 'image/jpeg'};base64,${image.blob}`);
          else if (image.url) setFrame(mediaUrl(image.url));
        }
      } catch (failure) {
        if (active) setError(failure instanceof Error ? failure.message : '读取取证失败');
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => { active = false; };
  }, [item?.id, sessionId, currentSession, client, mediaUrl]);

  const record = evidence ?? item?.raw ?? {};
  const slices = slicesOf(record);
  const waterfall = waterfallOf(record);
  const raw = rawOutputOf(record) || (item ? JSON.stringify(item.raw, null, 2) : '');
  const instruction =
    typeof record.instruction === 'string'
      ? record.instruction
      : item?.summary || '';
  const frameId = record.frame_id ?? item?.frame_id;
  const session = sessionId ?? currentSession;
  const evidenceId = item ? (item.request_id ?? item.id) : '—';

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
          <span className={`ev-id ${item?.lane ?? ''}`}>{evidenceId.length > 14 ? evidenceId.slice(0, 14) : evidenceId}</span>
          <div>
            <h3 id="insp-title">{item?.title ?? '决策取证详情'}</h3>
            <small className="mono muted">
              {session ? `SESSION ${session.slice(0, 8)}` : '无会话'} · {item ? formatTime(item.elapsed) : '—'}{frameId !== undefined ? ` · #F-${String(frameId)}` : ''}
            </small>
          </div>
        </div>
        <button type="button" className="btn" onClick={onClose} data-testid="evidence-close">完成</button>
      </header>
      <div className="insp-body">
        {loading ? <div className="evidence-loading">正在从会话记录读取取证…</div> : null}
        {error ? <div className="notice warn" role="status"><Icon name="alert" size={14} /><span>{error}（下方显示时间轴已保留的事件字段）</span></div> : null}
        <div className="insp-grid">
          {frame ? <img className="insp-frame" src={frame} alt="实际提交给模型的游戏帧" /> : <div className="insp-frame empty">此事件没有可用的画面证据</div>}
          <div className="insp-section">
            <h4>1. 输入帧与子目标上下文</h4>
            <div className="kv-list">
              <div className="kv-tile"><small>输入帧编号</small><strong>{frameId !== undefined ? `#F-${String(frameId)}` : '—'}</strong></div>
              <div className="kv-tile"><small>发送结论</small><strong>{sendLabel(record)}</strong></div>
              <div className="kv-tile" style={{ gridColumn: '1 / -1' }}><small>提交指令 / 请求</small><strong style={{ fontFamily: 'var(--font-sans)', fontWeight: 500 }}>{instruction || '—'}</strong></div>
            </div>
          </div>
        </div>

        <div className="insp-section">
          <h4>2. 原始模型输出（Lumine 2 协议）</h4>
          {raw ? <pre className="code-block">{tokenized(raw)}</pre> : <p className="muted" style={{ fontSize: 11.5 }}>此事件没有原始模型输出。</p>}
        </div>

        <div className="insp-section">
          <h4>3. {slices.length || 6} × 33 ms 动作切片矩阵与 SendInput 结果</h4>
          {slices.length ? (
            <div className="table-scroll">
              <table className="slice-table">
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
          ) : <p className="muted" style={{ fontSize: 11.5 }}>该事件没有动作切片。观察、规划和控制权事件不发送键鼠。</p>}
        </div>

        <div className="insp-section">
          <h4>4. 单步耗时瀑布（200 ms 实时预算对照）</h4>
          {waterfall.length ? (
            <div className="waterfall">
              {waterfall.map((row) => (
                <div className="wf-row" key={row.name}>
                  <span className="muted">{row.name}</span>
                  <div className="wf-track"><div className={`wf-fill ${row.tone}`} style={{ width: `${Math.min(100, Math.max(0, row.percent))}%` }} /></div>
                  <span className="mono" style={{ textAlign: 'right' }}>{Math.round(row.ms)} ms</span>
                </div>
              ))}
            </div>
          ) : <p className="muted" style={{ fontSize: 11.5 }}>此事件没有分阶段耗时记录。</p>}
        </div>
      </div>
    </dialog>
  );
}
