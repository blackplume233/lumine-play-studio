import type { TimelineItem } from '../lib/types';
import { formatTime, sashInfo } from '../lib/normalize';
import { useActivity, useStudioState } from '../lib/use-control';
import { Icon } from '../lib/icons';

const KEYCAPS = ['w', 'a', 's', 'd', 'shift', 'space', 'f', 'lmb'] as const;
const KEY_LABELS: Record<string, string> = {
  w: 'W', a: 'A', s: 'S', d: 'D', shift: 'Shf', space: 'Spc', f: 'F', lmb: 'LMB', rmb: 'RMB',
  ctrl: 'Ctrl', alt: 'Alt', e: 'E', q: 'Q',
};
const KEY_ALIASES: Record<string, string> = {
  left_shift: 'shift', lshift: 'shift', shift_l: 'shift', spacebar: 'space', mouse1: 'lmb', mouse_left: 'lmb', mouse2: 'rmb',
};

function tagOf(item: TimelineItem): { label: string; className: string } {
  if (item.kind === 'requires-action' || item.kind === 'approval') return { label: 'GATE', className: 'control' };
  if (item.kind === 'handoff') return { label: 'HANDOFF', className: 'boss' };
  if (item.kind === 'stop') return { label: 'STOP', className: 'control' };
  if (item.kind === 'tool') {
    const name = typeof item.raw.name === 'string' ? item.raw.name : 'tool';
    return { label: name === 'observe_game' ? 'OBSERVE' : name === 'execute_subgoal' ? 'EXEC' : 'TOOL', className: '' };
  }
  if (item.kind === 'decision') return { label: 'ACTION', className: '' };
  if (item.kind === 'goal') return { label: 'GOAL', className: 'plan' };
  if (item.lane === 'plan') return { label: 'PI', className: 'plan' };
  if (item.lane === 'control') return { label: 'CTRL', className: 'control' };
  return { label: 'EVENT', className: '' };
}

export function LiveStream({ onEvidence }: { onEvidence: (item: TimelineItem) => void }) {
  const timeline = useStudioState((state) => state.timeline);
  const telemetry = useStudioState((state) => state.telemetry);
  const sash = useStudioState((state) => state.sash);
  const activity = useActivity();
  const recent = timeline.slice(-14).reverse();
  const info = sashInfo(sash);
  const down = new Set(telemetry.keys.map((key) => KEY_ALIASES[key] ?? key));
  const extraKeys = telemetry.keys.map((key) => KEY_ALIASES[key] ?? key).filter((key) => !KEYCAPS.includes(key as typeof KEYCAPS[number]));
  const shownKeys = [...KEYCAPS, ...extraKeys].slice(0, 9);
  const mouse = `${telemetry.dx >= 0 ? '+' : ''}${telemetry.dx}, ${telemetry.dy >= 0 ? '+' : ''}${telemetry.dy}${telemetry.wheel ? `, ${telemetry.wheel}` : ''}`;

  return (
    <section className="inline-stream" id="live-stream" aria-label="Lumine 2 实时输出流与 30Hz 遥测" data-testid="live-stream">
      <div className="stream-head">
        <span className={`dot ${telemetry.accepted ? 'pulse' : ''}`} style={{ color: 'var(--cyan)' }} />
        <strong>Lumine 2 实时输出流</strong>
        <div className="stream-stats">
          <span className="mono muted" style={{ fontSize: 10.5 }}>SASH {info.episode} · {info.recent}</span>
          {info.percent !== null ? <span className="meter-track" aria-hidden="true"><span style={{ width: `${Math.min(100, Math.max(0, info.percent))}%` }} /></span> : null}
        </div>
      </div>
      <div className="stream-body">
        <div className="mini-telemetry">
          <div className="mini-keys" aria-label="30Hz 按键状态">
            {shownKeys.map((key) => (
              <span key={key} className={`mkey ${down.has(key) ? 'down' : ''}`}>{KEY_LABELS[key] ?? key.slice(0, 3).toUpperCase()}</span>
            ))}
          </div>
          <span className="mono muted">dx/dy {mouse}</span>
          <span className="mono" style={{ color: 'var(--ink-2)' }}>
            {telemetry.slice !== undefined ? `${telemetry.slice + 1}/6` : telemetry.accepted ? '已接受' : '—'}
          </span>
        </div>
        <div className="stream-feed" role="list" aria-label="模型决策输出流，点击查看取证">
          {activity.slice(-4).reverse().map((entry) => (
            <button
              key={entry.id}
              type="button"
              className="stream-line"
              role="listitem"
              title={entry.text}
              onClick={() => undefined}
            >
              <span className="mono muted">{new Date(entry.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
              <span className="stream-tag external">{entry.kind === 'approval' ? 'GATE' : 'EXT'}</span>
              <span className="stream-txt">{entry.caller ? `${entry.caller} · ` : ''}{entry.text}</span>
              <span className="mono muted"><Icon name="external" size={11} /></span>
            </button>
          ))}
          {recent.map((item) => {
            const tag = tagOf(item);
            return (
              <button
                key={item.id}
                type="button"
                className="stream-line"
                role="listitem"
                title={`${formatTime(item.elapsed)} · ${item.title}${item.summary ? ` · ${item.summary}` : ''}`}
                onClick={() => onEvidence(item)}
              >
                <span className="mono muted">{formatTime(item.elapsed)}</span>
                <span className={`stream-tag ${tag.className}`}>{tag.label}</span>
                <span className="stream-txt">{item.title}{item.summary ? ` · ${item.summary}` : ''}</span>
                <span className="mono muted">{item.latency_ms !== null && item.latency_ms !== undefined ? `${Math.round(item.latency_ms)}ms` : ''}</span>
              </button>
            );
          })}
          {!recent.length && !activity.length ? (
            <div className="stream-empty">等待 Lumine 2 输出。开始目标后会在此显示决策、审批与交接。</div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
