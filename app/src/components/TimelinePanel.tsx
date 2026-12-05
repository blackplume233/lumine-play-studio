import { useMemo, useState } from 'react';
import type { Lane, Owner, TimelineItem } from '../lib/types';
import { formatTime } from '../lib/normalize';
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
  onFold: (folded: boolean) => void;
  onSelect: (item: TimelineItem) => void;
  onSeek: (seconds: number) => void;
  onPlay: () => void;
  onLoadReplay: () => void;
  onOpenInspector: (item: TimelineItem) => void;
}

type Filter = 'all' | Lane;

interface Band {
  owner: Owner;
  from: number;
  to: number;
}

function bandsOf(items: TimelineItem[], total: number, fallback: Owner): Band[] {
  const controls = items
    .filter((item) => item.lane === 'control')
    .sort((a, b) => a.elapsed - b.elapsed);
  const bands: Band[] = [];
  for (let index = 0; index < controls.length; index += 1) {
    const item = controls[index]!;
    const next = controls[index + 1]?.elapsed ?? total;
    if (next <= item.elapsed) continue;
    const granted = item.kind === 'handoff' ? Boolean(item.raw.granted) : undefined;
    const owner = item.owner ?? (granted === true ? 'player' : granted === false ? 'agent' : fallback);
    bands.push({ owner, from: item.elapsed, to: Math.min(total, next) });
  }
  if (!bands.length) return [{ owner: fallback, from: 0, to: total }];
  const last = bands[bands.length - 1]!;
  if (last.to < total) bands.push({ owner: fallback, from: last.to, to: total });
  return bands;
}

function sendLabel(item: TimelineItem): string {
  const raw = item.raw;
  if (typeof raw.send_status === 'string' && raw.send_status) return raw.send_status;
  const slices = Array.isArray(raw.slices) ? raw.slices : [];
  if (slices.length) {
    const sent = slices.reduce((count, slice) => count + (slice && typeof slice === 'object' && 'input_sent' in slice && (slice as { input_sent?: boolean }).input_sent ? 1 : 0), 0);
    return `SendInput ${sent}/${slices.length}`;
  }
  if (typeof raw.input_sent === 'boolean') return raw.input_sent ? 'SendInput 已发送' : '零键鼠';
  if (typeof raw.error === 'string' && raw.error) return '执行失败';
  return '—';
}

function latencyLabel(item: TimelineItem): string | null {
  if (item.latency_ms !== null && item.latency_ms !== undefined) return `${Math.round(item.latency_ms)} ms`;
  const duration = Number(item.raw.duration);
  if (Number.isFinite(duration) && duration > 0) return `${Math.round(duration * 1000)} ms`;
  return null;
}

function evidenceId(item: TimelineItem): string {
  const raw = item.raw;
  const value = item.request_id ?? (typeof raw.id === 'string' ? raw.id : item.id);
  return value.length > 14 ? value.slice(0, 14) : value;
}

export function TimelinePanel(props: TimelinePanelProps) {
  const { items, total, currentTime, selected, owner, replayMode, playing, folded } = props;
  const [filter, setFilter] = useState<Filter>('all');
  const span = Math.max(1, total);
  const bands = useMemo(() => bandsOf(items, span, owner), [items, span, owner]);
  const ticks = useMemo(() => Array.from({ length: 7 }, (_, index) => (span * index) / 6), [span]);
  const playhead = Math.min(100, Math.max(0, (currentTime / span) * 100));
  const latency = selected ? latencyLabel(selected) : null;

  return (
    <article className={`panel-card timeline-card ${folded ? 'folded' : ''}`} id="timeline-panel" aria-labelledby="tl-title" data-testid="timeline-panel">
      <header className="tl-head">
        <h2 id="tl-title">任务与取证时间轴</h2>
        <div className="segmented" role="group" aria-label="轨道筛选">
          {(['all', 'plan', 'model', 'control'] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {value === 'all' ? '全部' : value === 'plan' ? 'Pi 规划' : value === 'model' ? 'Lumine 2' : '控制交接'}
            </button>
          ))}
        </div>
        <div className="tl-right">
          <button
            type="button"
            className="btn-xs"
            aria-pressed={replayMode ? playing : false}
            onClick={replayMode ? props.onPlay : props.onLoadReplay}
            title={replayMode ? (playing ? '暂停回放' : '播放回放') : '加载当前会话录像'}
            data-testid="timeline-play"
          >
            {replayMode ? (playing ? <><Icon name="pause" size={12} /> 暂停</> : <><Icon name="play" size={12} /> 回放</>) : <><Icon name="play" size={12} /> 加载回放</>}
          </button>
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
          <div className="tracks">
            <div className="track-row ruler">
              <label className="track-label" htmlFor="tl-seek">单调时钟</label>
              <div className="lane">
                {ticks.map((value, index) => (
                  <span
                    key={value}
                    className={`ruler-tick ${index === ticks.length - 1 ? 'end' : ''}`}
                    style={{ left: `${(index / 6) * 100}%` }}
                  >
                    {formatTime(value)}
                  </span>
                ))}
                <input
                  id="tl-seek"
                  className="seek"
                  type="range"
                  min={0}
                  max={span}
                  step={0.1}
                  value={Math.min(span, Math.max(0, currentTime))}
                  aria-label="拖动回放时间轴"
                  onChange={(event) => props.onSeek(Number(event.target.value))}
                />
              </div>
            </div>

            {(['plan', 'model', 'control'] as const).map((lane) => (
              <div className="track-row" key={lane} style={lane === 'control' ? { borderBottom: 0 } : undefined}>
                <span className="track-label">
                  <span className="dot" style={{ color: lane === 'plan' ? 'var(--blue)' : lane === 'model' ? 'var(--cyan)' : 'var(--amber)' }} />
                  {lane === 'plan' ? 'Pi 规划' : lane === 'model' ? 'Lumine 2' : '控制权'}
                </span>
                <div className="lane" id={`lane-${lane}`}>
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
                  {items.filter((item) => item.lane === lane).map((item) => {
                    const left = Math.min(97, Math.max(0, (item.elapsed / span) * 100));
                    const width = Math.max(4, Math.min(46, (Math.max(0.4, item.span) / span) * 100));
                    const boss = item.kind === 'handoff' && /boss|首领|血条|警戒/i.test(item.summary);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`tl-item ${lane}${boss ? ' boss' : ''} ${filter !== 'all' && filter !== lane ? 'dim' : ''}`}
                        style={{ left: `${left}%`, width: `${width}%` }}
                        aria-pressed={selected?.id === item.id}
                        title={`${formatTime(item.elapsed)} · ${item.title}${item.summary ? ` · ${item.summary}` : ''}`}
                        onClick={() => props.onSelect(item)}
                      >
                        {item.title}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}

            {!items.length ? <div className="tl-empty">尚无任务事件。开始目标后，Pi 规划、Lumine 2 决策和控制权交接会按单调时钟落在这里。</div> : null}
            <div className="cursor-layer" aria-hidden="true">
              <span className="playhead" style={{ left: `${playhead}%` }} />
            </div>
          </div>

          <div className="evidence-strip">
            {selected ? (
              <>
                <span className={`ev-id ${selected.kind === 'handoff' && /boss|首领/i.test(selected.summary) ? 'boss' : selected.lane}`}>{evidenceId(selected)}</span>
                <div className="ev-copy">
                  <strong>{selected.title}</strong>
                  <p>{selected.summary || `${selected.lane === 'plan' ? 'Pi 规划' : selected.lane === 'model' ? 'Lumine 2' : '控制权'}事件`}</p>
                </div>
                <div className="ev-pills">
                  {latency ? <span className="mini-pill">{latency}</span> : null}
                  <span className="mini-pill">{sendLabel(selected)}</span>
                </div>
                <button type="button" className="btn" onClick={() => props.onOpenInspector(selected)} data-testid="evidence-open">
                  取证详情 ↗
                </button>
              </>
            ) : (
              <div className="ev-copy">
                <strong>选择时间轴事件查看取证</strong>
                <p>点选任一事件可定位回放并查看实际提交帧、原始输出、6×33ms 动作切片与耗时。</p>
              </div>
            )}
          </div>
        </div>
      )}
    </article>
  );
}
