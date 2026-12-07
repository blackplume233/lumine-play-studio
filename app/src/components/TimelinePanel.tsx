import { useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import type { Lane, Owner, TimelineItem } from '../lib/types';
import { actionSummaryOf, actionsOf, callerLabel, formatTime } from '../lib/normalize';
import { brainThinkingOf, durationMsOf, isSashStep, modelThoughtsOf, sentReceiptCount } from '../lib/trace';
import { Icon } from '../lib/icons';

interface TimelinePanelProps {
  items: TimelineItem[];
  total: number;
  currentTime: number;
  selected: TimelineItem | null;
  owner: Owner;
  replayMode: boolean;
  playing: boolean;
  folded: boolean;
  canPlay: boolean;
  canReturnLive: boolean;
  onFold: (folded: boolean) => void;
  onSelect: (item: TimelineItem) => void;
  onSeek: (seconds: number) => void;
  onSeekCommit: (seconds: number) => void;
  onPlay: () => void;
  onLoadReplay: () => void;
  onGoLive: () => void;
  onOpenInspector: (item: TimelineItem) => void;
}

type Filter = 'all' | Lane;
type TimelineView = 'trace' | 'lanes';

const LANES = { plan: '规划', model: '模型', control: '控制权' };

interface Band {
  owner: Owner;
  from: number;
  to: number;
}

function bandsOf(items: TimelineItem[], total: number, fallback: Owner): Band[] {
  const changes = items.filter((item) => item.owner && ['attached', 'autonomy', 'grant', 'handoff', 'owner', 'stop'].includes(item.kind));
  const bands: Band[] = [];
  for (let index = 0; index < changes.length; index += 1) {
    const item = changes[index]!;
    const to = Math.min(changes[index + 1]?.elapsed ?? total, total);
    if (item.owner && to > item.elapsed) bands.push({ owner: item.owner, from: item.elapsed, to });
  }
  if (!bands.length) return [{ owner: fallback, from: 0, to: total }];
  return bands;
}

function placeItems(items: TimelineItem[], span: number) {
  const lanes = { plan: [], model: [], control: [] } as Record<Lane, { item: TimelineItem; left: number; width: number; row: number }[]>;
  const ends: Record<Lane, number[]> = { plan: [], model: [], control: [] };
  for (const item of items) {
    const width = Math.max(5, Math.min(46, (item.span / span) * 100));
    const left = Math.max(0, Math.min(100 - width, (item.elapsed / span) * 100));
    const laneEnds = ends[item.lane];
    const available = laneEnds.findIndex((end) => end + 0.5 <= left);
    const row = available < 0 ? laneEnds.length : available;
    laneEnds[row] = left + width;
    lanes[item.lane].push({ item, left, width, row });
  }
  return { lanes, ends };
}

function sendLabel(item: TimelineItem): string {
  const raw = item.raw;
  if (typeof raw.send_status === 'string' && raw.send_status) return raw.send_status;
  const slices = Array.isArray(raw.slices) ? raw.slices : [];
  if (slices.length) {
    return `SendInput ${sentReceiptCount(slices)}/${slices.length}`;
  }
  if (typeof raw.input_sent === 'boolean') return raw.input_sent ? 'SendInput 已发送' : '零键鼠';
  if (typeof raw.error === 'string' && raw.error) return '执行失败';
  return '';
}

function latencyLabel(item: TimelineItem): string | null {
  if (item.latency_ms !== null && item.latency_ms !== undefined) return `${Math.round(item.latency_ms)} ms`;
  const duration = durationMsOf(item.raw);
  return duration === undefined ? null : `${Math.round(duration)} ms`;
}

function evidenceId(item: TimelineItem): string {
  const raw = item.raw;
  const value = item.request_id ?? (typeof raw.id === 'string' ? raw.id : item.id);
  return value.length > 14 ? value.slice(0, 14) : value;
}

function traceCategory(item: TimelineItem, thinking: string): string {
  if (thinking || item.kind === 'thinking' || item.kind === 'thinking_delta') return '大脑思考';
  if (item.kind === 'tool') return '工具调用';
  if (item.kind === 'tool_result') return '工具结果';
  if (isSashStep(item)) return '小脑步骤';
  return LANES[item.lane];
}

function TraceRows({ items, selected, onSelect, onOpen }: {
  items: readonly TimelineItem[];
  selected: TimelineItem | null;
  onSelect: (item: TimelineItem) => void;
  onOpen: (item: TimelineItem) => void;
}) {
  if (!items.length) return <p className="trace-empty muted">暂无事件</p>;
  return (
    <ol className="trace-rows" aria-label="按时间排序的事件" data-testid="timeline-trace">
      {items.map((item) => {
        const source = callerLabel(item.caller);
        const step = isSashStep(item);
        const thinking = brainThinkingOf(item);
        const thought = step ? modelThoughtsOf(item.raw).join(' ') : thinking;
        const actions = step ? actionsOf(item.raw) : [];
        const receipts = Array.isArray(item.raw.slices) ? item.raw.slices : [];
        const result = step && Array.isArray(item.raw.slices)
          ? `回执 ${receipts.length} · 已发 ${sentReceiptCount(receipts)}`
          : actionSummaryOf(item.raw)?.label || sendLabel(item);
        const detail = thought || item.summary;
        return (
          <li key={item.id} className={selected?.id === item.id ? 'selected' : ''}>
            <button className="trace-row" type="button" aria-pressed={selected?.id === item.id} onClick={() => onSelect(item)}>
              <time className="mono muted">{formatTime(item.elapsed)}</time>
              <span className={`ev-id ${item.lane}`}>{traceCategory(item, thinking)}</span>
              <span className="trace-row-copy">
                <strong>{item.title}</strong>
                {detail && detail !== item.title ? <span className="muted">{detail}</span> : null}
              </span>
              {source || result ? <span className="trace-row-status muted">{[source, result].filter(Boolean).join(' · ')}</span> : null}
              <span className="mono muted">{latencyLabel(item)}</span>
              {actions.length ? <span className="trace-row-actions mono" aria-label="提议动作">
                {actions.map((action) => (
                  <span key={action.index} title={action.label}>{action.mouse}{action.keys !== '—' ? ` · ${action.keys}` : ''}</span>
                ))}
              </span> : null}
            </button>
            <button type="button" className="btn-xs trace-row-evidence" aria-label={`查看取证 · ${item.title}`} onClick={() => onOpen(item)}>↗</button>
          </li>
        );
      })}
    </ol>
  );
}

export function TimelinePanel(props: TimelinePanelProps) {
  const { items, total, currentTime, selected, owner, replayMode, playing, folded, canPlay, canReturnLive, onSeek, onSeekCommit } = props;
  const [filter, setFilter] = useState<Filter>('all');
  const [view, setView] = useState<TimelineView>('lanes');
  const [dragSpan, setDragSpan] = useState<number | null>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; span: number; seconds: number } | null>(null);
  const span = dragSpan ?? Math.max(1, total);
  const bands = useMemo(() => view === 'lanes' ? bandsOf(items, span, owner) : [], [items, span, owner, view]);
  const placement = useMemo(() => view === 'lanes' ? placeItems(items, span) : null, [items, span, view]);
  const visibleRows = useMemo(() => filter === 'all' ? items : items.filter((item) => item.lane === filter), [items, filter]);
  const ticks = useMemo(() => Array.from({ length: 7 }, (_, index) => (span * index) / 6), [span]);
  const time = Math.min(span, Math.max(0, currentTime));
  const playhead = (time / span) * 100;
  const latency = selected ? latencyLabel(selected) : null;
  const caller = selected ? callerLabel(selected.caller) : '';
  const action = selected ? actionSummaryOf(selected.raw) : null;
  const send = selected && !action ? sendLabel(selected) : '';

  const secondsAt = (clientX: number, limit: number) => {
    const bounds = ruler.current?.getBoundingClientRect();
    return bounds?.width ? Math.max(0, Math.min(1, (clientX - bounds.left) / bounds.width)) * limit : time;
  };

  const startScrub = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || drag.current || !(event.target instanceof Element) || event.target.closest('.tl-item')) return;
    const seconds = secondsAt(event.clientX, span);
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    handle.current?.focus({ preventScroll: true });
    drag.current = { id: event.pointerId, span, seconds };
    setDragSpan(span);
    onSeek(seconds);
  };

  const moveScrub = (event: PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    active.seconds = secondsAt(event.clientX, active.span);
    onSeek(active.seconds);
  };

  const finishScrub = (event: PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    drag.current = null;
    setDragSpan(null);
    onSeekCommit(event.type === 'pointerup' ? secondsAt(event.clientX, active.span) : active.seconds);
  };

  const seekWithKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = Math.max(0.1, span / 100);
    let seconds: number;
    switch (event.key) {
      case 'ArrowLeft': case 'ArrowDown': seconds = time - step; break;
      case 'ArrowRight': case 'ArrowUp': seconds = time + step; break;
      case 'PageDown': seconds = time - step * 10; break;
      case 'PageUp': seconds = time + step * 10; break;
      case 'Home': seconds = 0; break;
      case 'End': seconds = span; break;
      default: return;
    }
    event.preventDefault();
    seconds = Math.max(0, Math.min(span, seconds));
    onSeek(seconds);
    onSeekCommit(seconds);
  };

  return (
    <article className={`panel-card timeline-card ${folded ? 'folded' : ''}`} id="timeline-panel" aria-labelledby="tl-title" data-testid="timeline-panel">
      <header className="tl-head">
        <h2 id="tl-title">时间轴</h2>
        {!folded ? (
          <>
            <div className="segmented" role="group" aria-label="时间轴视图">
              <button type="button" aria-pressed={view === 'trace'} onClick={() => setView('trace')}>追踪明细</button>
              <button type="button" aria-pressed={view === 'lanes'} onClick={() => setView('lanes')}>泳道</button>
            </div>
            <div className="segmented" role="group" aria-label="轨道筛选">
              {(['all', 'plan', 'model', 'control'] as const).map((value) => (
                <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>
                  {value === 'all' ? '全部' : value === 'control' ? '控制' : LANES[value]}
                </button>
              ))}
            </div>
          </>
        ) : null}
        <div className="tl-right">
          <button
            disabled={!canPlay}
            type="button"
            className="btn-xs"
            aria-pressed={replayMode ? playing : false}
            onClick={replayMode ? props.onPlay : props.onLoadReplay}
            title={replayMode ? (playing ? '暂停回放' : '播放回放') : '加载当前会话录像'}
            data-testid="timeline-play"
          >
            {replayMode ? (playing ? <><Icon name="pause" size={12} /> 暂停</> : <><Icon name="play" size={12} /> 回放</>) : <><Icon name="play" size={12} /> 加载回放</>}
          </button>
          {canReturnLive ? <button type="button" className="btn-xs" onClick={props.onGoLive} data-testid="timeline-go-live">回到实时</button> : null}
          <time className="mono muted tl-clock" style={{ fontSize: 11.5 }}>{formatTime(currentTime)} / {formatTime(span)}</time>
          <button
            type="button"
            className="btn-xs"
            aria-expanded={!folded}
            onClick={() => props.onFold(!folded)}
          >
            {folded ? '展开 ▾' : '收起 ▴'}
          </button>
        </div>
      </header>
      {folded ? null : (
        <div className="tl-body">
          <div className={`tracks-viewport ${view === 'trace' ? 'trace-view' : ''}`}>
          <div
            className="tracks"
            onPointerDown={startScrub}
            onPointerMove={moveScrub}
            onPointerUp={finishScrub}
            onPointerCancel={finishScrub}
            onLostPointerCapture={finishScrub}
          >
            <div className="track-row ruler">
              <span className="track-label">会话时间</span>
              <div className="lane" ref={ruler}>
                {ticks.map((value, index) => (
                  <span
                    key={value}
                    className={`ruler-tick ${index === ticks.length - 1 ? 'end' : ''}`}
                    style={{ left: `${(index / 6) * 100}%` }}
                  >
                    {formatTime(value)}
                  </span>
                ))}
                <span className="ruler-track" aria-hidden="true" />
              </div>
            </div>

            {placement && (['plan', 'model', 'control'] as const).map((lane) => {
              const minHeight = 31 + Math.max(0, placement.ends[lane].length - 1) * 26;
              return (
              <div className="track-row" key={lane} style={{ minHeight, borderBottom: lane === 'control' ? 0 : undefined }}>
                <span className="track-label">
                  <span className="dot" style={{ color: lane === 'plan' ? 'var(--blue)' : lane === 'model' ? 'var(--cyan)' : 'var(--amber)' }} />
                  {LANES[lane]}
                </span>
                <div className="lane" id={`lane-${lane}`} style={{ minHeight: lane === 'control' ? minHeight : minHeight - 1 }}>
                  {lane === 'control'
                    ? bands.map((band, index) => (
                        <div
                          key={`${band.owner}-${index}`}
                          className={`owner-band ${band.owner}`}
                          style={{
                            left: `${(band.from / span) * 100}%`,
                            width: `${Math.max(0, Math.min(100, ((band.to - band.from) / span) * 100))}%`,
                          }}
                        />
                      ))
                    : null}
                  {placement.lanes[lane].map(({ item, left, width, row }) => {
                    const boss = item.owner === 'boss' || (item.kind === 'handoff' && /boss|首领|血条|警戒/i.test(item.summary));
                    const source = callerLabel(item.caller);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`tl-item ${lane}${boss ? ' boss' : ''} ${filter !== 'all' && filter !== lane ? 'dim' : ''}`}
                        style={{ left: `${left}%`, width: `${width}%`, top: 4 + row * 26 }}
                        aria-pressed={selected?.id === item.id}
                        title={[formatTime(item.elapsed), source, item.title, item.summary].filter(Boolean).join(' · ')}
                        onClick={() => props.onSelect(item)}
                      >
                        {source ? `${source} · ${item.title}` : item.title}
                      </button>
                    );
                  })}
                </div>
              </div>
              );
            })}

            {view === 'lanes' && !items.length ? <div className="tl-empty">暂无事件</div> : null}
            <div className="cursor-layer">
              <span className="playhead" style={{ left: `${playhead}%` }} aria-hidden="true" />
              <div
                ref={handle}
                id="tl-seek"
                className="tl-playhead-handle"
                style={{ left: `${playhead}%` }}
                role="slider"
                tabIndex={0}
                aria-label="时间轴播放头"
                aria-valuemin={0}
                aria-valuemax={span}
                aria-valuenow={time}
                aria-valuetext={formatTime(time)}
                onKeyDown={seekWithKey}
              />
            </div>
          </div>
          {view === 'trace' ? <TraceRows items={visibleRows} selected={selected} onSelect={props.onSelect} onOpen={props.onOpenInspector} /> : null}
          </div>

          <div className="evidence-strip">
            {selected ? (
              <>
                <span className={`ev-id ${selected.kind === 'handoff' && /boss|首领/i.test(selected.summary) ? 'boss' : selected.lane}`}>{evidenceId(selected)}</span>
                <div className="ev-copy">
                  <strong>{selected.title}</strong>
                  {selected.summary ? <p>{selected.summary}</p> : null}
                </div>
                <div className="ev-pills">
                  {caller ? <span className="mini-pill">{caller}</span> : null}
                  {latency ? <span className="mini-pill">{latency}</span> : null}
                  {action ? <span className="mini-pill" data-testid="timeline-action-summary" title={`${action.proposed} 条提议，${action.receipts} 条 Windows 回执`}>{action.label}</span> : null}
                  {send ? <span className="mini-pill" data-testid="timeline-send-status">{send}</span> : null}
                </div>
                <button type="button" className="btn" onClick={() => props.onOpenInspector(selected)} data-testid="evidence-open">
                  取证详情 ↗
                </button>
              </>
            ) : (
              <div className="ev-copy">
                <strong>选择事件查看取证</strong>
              </div>
            )}
          </div>
        </div>
      )}
    </article>
  );
}
