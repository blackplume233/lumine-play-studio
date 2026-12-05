import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import type { Replay, TimelineItem, Telemetry } from '../lib/types';
import { formatTime, sashInfo } from '../lib/normalize';
import { useControlClient, useNotify, useStudioState } from '../lib/use-control';
import { readNumber, storeNumber } from '../lib/theme';
import { Icon } from '../lib/icons';
import { TimelinePanel } from './TimelinePanel';

interface WorkspaceProps {
  onOpenLibrary: () => void;
  onEvidence: (item: TimelineItem) => void;
  selected: TimelineItem | null;
  onSelect: (item: TimelineItem) => void;
  items: TimelineItem[];
  total: number;
  replay: Replay | null;
  replayLoading: boolean;
  replayError: string | null;
  stageMode: 'live' | 'replay';
  onLoadReplay: () => void;
  onGoLive: () => void;
}

function telemetryOf(item: TimelineItem | null): Telemetry | null {
  if (!item) return null;
  const raw = item.raw;
  const slice = Array.isArray(raw.slices) ? raw.slices.find((entry) => entry && typeof entry === 'object') : null;
  const sliceRecord = slice && typeof slice === 'object' ? slice as Record<string, unknown> : {};
  const keysRaw = raw.keys ?? sliceRecord.keys;
  const keys = Array.isArray(keysRaw) ? keysRaw.filter((key): key is string => typeof key === 'string') : [];
  const dx = Number(raw.dx ?? sliceRecord.dx ?? 0);
  const dy = Number(raw.dy ?? sliceRecord.dy ?? 0);
  const wheel = Number(raw.wheel ?? sliceRecord.wheel ?? 0);
  const accepted = Boolean(raw.accepted ?? sliceRecord.accepted ?? raw.input_sent);
  return {
    keys,
    dx: Number.isFinite(dx) ? dx : 0,
    dy: Number.isFinite(dy) ? dy : 0,
    wheel: Number.isFinite(wheel) ? wheel : 0,
    accepted,
  };
}

function sendText(item: TimelineItem | null, telemetry: Telemetry): string {
  if (item) {
    const raw = item.raw;
    if (typeof raw.send_status === 'string' && raw.send_status) return raw.send_status;
    const slices = Array.isArray(raw.slices) ? raw.slices : [];
    if (slices.length) {
      const sent = slices.reduce((count, slice) => count + (slice && typeof slice === 'object' && (slice as { input_sent?: boolean }).input_sent ? 1 : 0), 0);
      return `SendInput ${sent}/${slices.length}`;
    }
    if (typeof raw.input_sent === 'boolean') return raw.input_sent ? 'SendInput 已发送' : '零键鼠';
  }
  if (telemetry.slice !== undefined) return `${telemetry.slice + 1}/6`;
  return telemetry.accepted ? '已接受' : '未发送';
}

const KEYCAPS = ['w', 'a', 's', 'd', 'shift', 'space', 'f', 'lmb'] as const;
const KEY_LABELS: Record<string, string> = { w: 'W', a: 'A', s: 'S', d: 'D', shift: 'Shift', space: 'Space', f: 'F', lmb: 'LMB', rmb: 'RMB' };
const ALIASES: Record<string, string> = { left_shift: 'shift', lshift: 'shift', spacebar: 'space', mouse1: 'lmb', mouse_left: 'lmb' };

function TelemetryHUD({ telemetry, latency, send }: { telemetry: Telemetry; latency: string | null; send: string }) {
  const down = new Set(telemetry.keys.map((key) => ALIASES[key] ?? key));
  const extra = [...down].filter((key) => !KEYCAPS.includes(key as typeof KEYCAPS[number])).slice(0, 2);
  return (
    <div className="hud-strip" aria-label="30Hz 键鼠动作遥测">
      <div className="key-cluster">
        <span style={{ color: 'rgba(235,235,245,0.52)', marginRight: 3 }}>30Hz</span>
        {[...KEYCAPS, ...extra].map((key) => (
          <span key={key} className={`keycap ${down.has(key) ? 'down' : ''}`}>{KEY_LABELS[key] ?? key.slice(0, 3).toUpperCase()}</span>
        ))}
      </div>
      <div className="hud-metrics mono">
        <span className="hud-stat">鼠标 <strong>{telemetry.dx >= 0 ? '+' : ''}{telemetry.dx}, {telemetry.dy >= 0 ? '+' : ''}{telemetry.dy}{telemetry.wheel ? `, ${telemetry.wheel}` : ''}</strong></span>
        <span className="hud-stat">推理 <strong>{latency ?? '—'}</strong></span>
        <span className="hud-stat">输出 <strong>{send}</strong></span>
      </div>
    </div>
  );
}

export function Workspace(props: WorkspaceProps) {
  const client = useControlClient();
  const notify = useNotify();
  const preview = useStudioState((state) => state.preview);
  const telemetry = useStudioState((state) => state.telemetry);
  const sash = useStudioState((state) => state.sash);
  const target = useStudioState((state) => state.target);
  const session = useStudioState((state) => state.session_id);
  const owner = useStudioState((state) => state.owner);
  const [hud, setHud] = useState(true);
  const [folded, setFolded] = useState(false);
  const [timelineHeight, setTimelineHeight] = useState(() => readNumber('lumine.timelineHeight', 292));
  const [position, setPosition] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [segmentIndex, setSegmentIndex] = useState(0);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [failedPreview, setFailedPreview] = useState<string | null>(null);
  const [observing, setObserving] = useState(false);
  const workspace = useRef<HTMLElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const pendingSeek = useRef<number | null>(null);
  const autoPlay = useRef(false);
  const divider = useRef<HTMLDivElement>(null);

  const replay = props.replay;
  const segments = replay?.segments ?? [];
  const activeSegment = !replay?.video && segments.length ? segments[Math.min(segmentIndex, segments.length - 1)] : null;
  const source = replay ? replay.video ?? activeSegment?.url ?? '' : '';
  const base = replay ? (replay.video ? replay.start : activeSegment?.start ?? 0) : 0;

  useEffect(() => {
    setVideoError(null);
    setPlaying(false);
    setSegmentIndex(0);
    if (replay) setPosition(replay.start);
  }, [replay]);

  useEffect(() => {
    if (props.stageMode !== 'replay') {
      setPosition(preview?.elapsed ?? 0);
    }
  }, [preview?.elapsed, props.stageMode]);

  const seekTo = (absolute: number) => {
    const clamped = Math.max(0, Math.min(props.total, absolute));
    setPosition(clamped);
    const node = video.current;
    if (!replay || !node) return;
    if (replay.video) {
      if (node.readyState === 0) {
        pendingSeek.current = clamped;
        autoPlay.current = playing;
        return;
      }
      node.currentTime = Math.max(0, Math.min(node.duration || Infinity, clamped - replay.start));
      return;
    }
    const index = segments.findIndex((segment) => clamped >= segment.start && clamped <= (segment.end ?? segment.start + (segment.duration ?? 0)));
    if (index >= 0) {
      if (index !== segmentIndex) {
        pendingSeek.current = clamped;
        autoPlay.current = playing;
        setSegmentIndex(index);
      } else {
        node.currentTime = Math.max(0, clamped - (segments[index]?.start ?? 0));
      }
    }
  };

  useEffect(() => {
    if (props.stageMode === 'replay' && props.selected) seekTo(props.selected.elapsed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.selected?.id, props.stageMode, replay]);

  useEffect(() => {
    const node = video.current;
    if (!node || !source) return;
    const onLoaded = () => {
      if (pendingSeek.current !== null) {
        node.currentTime = Math.max(0, pendingSeek.current - base);
        pendingSeek.current = null;
        if (autoPlay.current) {
          void node.play().catch(() => undefined);
          autoPlay.current = false;
        }
      }
    };
    node.addEventListener('loadedmetadata', onLoaded);
    return () => node.removeEventListener('loadedmetadata', onLoaded);
  }, [source, base]);

  const togglePlay = () => {
    const node = video.current;
    if (!node) return;
    if (node.paused) {
      void node.play().then(() => setPlaying(true)).catch((error: unknown) => {
        notify(error instanceof Error ? error.message : '无法播放录像', 'error');
      });
    } else {
      node.pause();
      setPlaying(false);
    }
  };

  const observe = async () => {
    if (!session) {
      notify('请先附加游戏窗口。', 'error');
      return;
    }
    setObserving(true);
    try {
      await client.rpc('observe_game', { session_id: session }, { timeoutMs: 15_000 });
      notify('已请求一次画面观察，零键鼠发送。', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '观察失败', 'error');
    } finally {
      setObserving(false);
    }
  };

  const bindDivider = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || folded) return;
    const handle = divider.current;
    const host = workspace.current;
    if (!handle || !host) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = timelineHeight;
    handle.setPointerCapture(event.pointerId);
    handle.classList.add('dragging');
    document.body.classList.add('dragging-layout');
    const move = (moveEvent: PointerEvent) => {
      if (!handle.hasPointerCapture(moveEvent.pointerId)) return;
      const max = Math.min(460, Math.max(240, host.clientHeight - 240));
      const next = Math.round(Math.max(236, Math.min(max, startHeight - (moveEvent.clientY - startY))));
      setTimelineHeight(next);
      storeNumber('lumine.timelineHeight', next);
    };
    const end = () => {
      handle.classList.remove('dragging');
      document.body.classList.remove('dragging-layout');
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('lostpointercapture', end);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('lostpointercapture', end);
  };

  const item = props.selected;
  const eventTelemetry = telemetryOf(item);
  const shownTelemetry = props.stageMode === 'replay' && eventTelemetry ? eventTelemetry : telemetry;
  const evLatency = item ? (item.latency_ms !== null && item.latency_ms !== undefined ? `${Math.round(item.latency_ms)} ms` : Number(item.raw.duration) > 0 ? `${Math.round(Number(item.raw.duration) * 1000)} ms` : null) : null;
  const info = sashInfo(props.stageMode === 'replay' && item && item.raw.sash && typeof item.raw.sash === 'object' ? item.raw.sash as Record<string, unknown> : sash);
  const previewUrl = preview?.url && preview.url !== failedPreview ? client.mediaUrl(preview.url, preview.elapsed) : '';
  const posterUrl = replay?.poster ? client.mediaUrl(replay.poster) : '';
  const live = props.stageMode === 'live';
  const emptyLive = live && !previewUrl;
  const emptyReplay = !live && !replay;
  const videoPoster = posterUrl || undefined;

  return (
    <section
      ref={workspace}
      id="workspace"
      className={`workspace ${folded ? 'folded' : ''}`}
      style={{ '--timeline-height': `${timelineHeight}px` } as CSSProperties}
      aria-label="游戏画面与任务取证时间轴"
    >
      <article className="stage-card" id="stage-card" aria-label="游戏实况与回放视口">
        {live && previewUrl ? (
          <img src={previewUrl} alt="游戏实时画面" onError={() => setFailedPreview(preview?.url ?? null)} />
        ) : null}
        {!live && source ? (
          <video
            ref={video}
            src={client.mediaUrl(source)}
            poster={videoPoster}
            playsInline
            preload="metadata"
            onClick={togglePlay}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => {
              setPlaying(false);
              if (!replay?.video && segmentIndex + 1 < segments.length) {
                pendingSeek.current = segments[segmentIndex + 1]!.start;
                autoPlay.current = true;
                setSegmentIndex(segmentIndex + 1);
              }
            }}
            onTimeUpdate={(event) => setPosition(base + event.currentTarget.currentTime)}
            onError={() => setVideoError('录像无法加载或尚未完成编码。')}
            aria-label="历史会话录像"
          />
        ) : null}
        {!live && !source && posterUrl ? <img src={posterUrl} alt="回放海报帧" /> : null}

        {live && emptyLive ? (
          <div className="stage-empty">
            <div className="stage-empty-inner">
              <span className="stage-empty-icon"><Icon name="monitor" size={26} /></span>
              <h3>{!target ? '未绑定游戏窗口' : !session ? '窗口已找到，尚未附加' : '正在等待新鲜画面'}</h3>
              <p>
                {!target
                  ? '打开游戏库扫描窗口并选用预设，附加后这里会显示真实游戏画面。'
                  : !session
                    ? '在游戏库中选用预设并附加窗口，Pi 才能观察画面。'
                    : '执行端每 200ms 提供最新帧；若画面超时，可手动请求一次观察。'}
              </p>
              <div className="btn-row" style={{ justifyContent: 'center' }}>
                {!target || !session ? (
                  <button type="button" className="btn primary" onClick={props.onOpenLibrary}>
                    <Icon name="grid" size={14} /> 打开游戏库
                  </button>
                ) : (
                  <button type="button" className="btn primary" onClick={() => void observe()} disabled={observing}>
                    <Icon name="eye" size={14} /> {observing ? '观察中…' : '观察一次'}
                  </button>
                )}
                {session ? (
                  <button type="button" className="btn" onClick={props.onLoadReplay} data-testid="stage-load-replay">
                    <Icon name="play" size={14} /> 加载回放
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        {!live && emptyReplay ? (
          <div className="stage-empty">
            <div className="stage-empty-inner">
              <span className="stage-empty-icon"><Icon name="play" size={26} /></span>
              <h3>{props.replayLoading ? '正在加载会话录像…' : '尚未加载回放'}</h3>
              <p>{props.replayError ?? (session ? '从当前会话加载录像、事件与决策证据，或回到实时画面。' : '先附加游戏窗口开始会话，之后可从游戏库或时间轴加载历史回放。')}</p>
              <div className="btn-row" style={{ justifyContent: 'center' }}>
                {session ? (
                  <button type="button" className="btn primary" onClick={props.onLoadReplay} disabled={props.replayLoading}>
                    <Icon name="download" size={14} /> {props.replayLoading ? '加载中…' : '加载当前会话回放'}
                  </button>
                ) : (
                  <button type="button" className="btn primary" onClick={props.onOpenLibrary}>
                    <Icon name="grid" size={14} /> 打开游戏库
                  </button>
                )}
                <button type="button" className="btn" onClick={props.onGoLive} data-testid="stage-go-live">
                  <Icon name="monitor" size={14} /> 回到实时
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {!live && source && videoError ? (
          <div className="notice error" style={{ position: 'absolute', bottom: 70, left: 14, right: 14, zIndex: 4 }}>
            <Icon name="alert" size={14} /> {videoError}
          </div>
        ) : null}

        {!live && replay && !source && !posterUrl && !props.replayLoading ? (
          <div className="stage-empty">
            <div className="stage-empty-inner">
              <span className="stage-empty-icon"><Icon name="image" size={26} /></span>
              <h3>录像尚未编码</h3>
              <p>事件与决策已经保留；可先在时间轴查看取证，录像完成后再播放。</p>
              <button type="button" className="btn" onClick={props.onGoLive}>回到实时</button>
            </div>
          </div>
        ) : null}

        <div className="stage-float-top">
          <span className={`float-pill ${live ? 'live' : 'replay'}`}>
            <span className={`dot ${live && previewUrl ? 'pulse' : ''}`} />
            {live
              ? previewUrl ? '实时画面 · LIVE 5 Hz' : '实时画面 · 等待中'
              : `历史回放 · ${formatTime(position)} · 只读`}
          </span>
          <div className="float-group">
            <div className="sash-capsule" title="Lumine 2 SASH 双时间尺度记忆水位">
              <span>SASH</span>
              <span className="mono">情节 {info.episode}</span>
              <span style={{ opacity: 0.4 }}>·</span>
              <span className="mono">近期 {info.recent}</span>
              {info.percent !== null ? <span className="meter-track" aria-hidden="true"><span style={{ width: `${Math.min(100, Math.max(0, info.percent))}%` }} /></span> : null}
            </div>
            <button type="button" className="float-btn" aria-pressed={hud} onClick={() => setHud((value) => !value)}>遥测 HUD</button>
            {live ? (
              <>
                <button type="button" className="float-btn" onClick={() => void observe()} disabled={!session || observing}>
                  {observing ? '观察中…' : '观察一次'}
                </button>
                <button type="button" className="float-btn" onClick={props.onLoadReplay} disabled={!session} data-testid="stage-load-replay-float">
                  回放
                </button>
              </>
            ) : (
              <button type="button" className="float-btn" onClick={props.onGoLive} data-testid="stage-go-live-float">回到实时 ↗</button>
            )}
          </div>
        </div>

        {hud && (session || replay) ? <TelemetryHUD telemetry={shownTelemetry} latency={evLatency} send={sendText(item, shownTelemetry)} /> : null}

        {!live && replay && segments.length > 1 && !replay.video ? (
          <div className="float-group" style={{ position: 'absolute', left: 14, bottom: 64, zIndex: 3 }}>
            {segments.map((segment, index) => (
              <button
                key={`${segment.url}-${index}`}
                type="button"
                className="btn-xs"
                aria-pressed={segmentIndex === index}
                onClick={() => {
                  pendingSeek.current = segment.start;
                  setSegmentIndex(index);
                  setPosition(segment.start);
                }}
                title={`${formatTime(segment.start)}${segment.duration ? ` · ${segment.duration.toFixed(1)}s` : ''}`}
              >
                分段 {index + 1}
              </button>
            ))}
          </div>
        ) : null}

        {!live && source ? (
          <button
            type="button"
            className="float-btn"
            aria-label={playing ? '暂停回放' : '播放回放'}
            onClick={togglePlay}
            style={{ position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)', width: 54, height: 54, justifyContent: 'center', opacity: playing ? 0 : 1, pointerEvents: playing ? 'none' : 'auto' }}
          >
            <Icon name="play" size={22} />
          </button>
        ) : null}
      </article>

      <div
        ref={divider}
        className="divider"
        id="timeline-divider"
        role="separator"
        aria-label="调整时间轴高度"
        aria-orientation="horizontal"
        aria-valuemin={236}
        aria-valuemax={460}
        aria-valuenow={timelineHeight}
        tabIndex={folded ? -1 : 0}
        onPointerDown={bindDivider}
        onKeyDown={(event) => {
          if (folded) return;
          const delta = event.key === 'ArrowUp' ? 16 : event.key === 'ArrowDown' ? -16 : 0;
          if (!delta) return;
          event.preventDefault();
          const next = Math.max(236, Math.min(460, timelineHeight + delta));
          setTimelineHeight(next);
          storeNumber('lumine.timelineHeight', next);
        }}
      />

      <TimelinePanel
        items={props.items}
        total={props.total}
        currentTime={props.stageMode === 'replay' ? position : preview?.elapsed ?? position}
        selected={props.selected}
        owner={owner}
        replayMode={!live}
        playing={playing}
        folded={folded}
        onFold={setFolded}
        onSelect={(next) => {
          props.onSelect(next);
          seekTo(next.elapsed);
        }}
        onSeek={(seconds) => {
          const near = [...props.items].reverse().find((entry) => entry.elapsed <= seconds) ?? null;
          if (near) props.onSelect(near);
          if (props.stageMode === 'live') {
            props.onLoadReplay();
            setPosition(seconds);
          } else {
            seekTo(seconds);
          }
        }}
        onPlay={togglePlay}
        onLoadReplay={props.onLoadReplay}
        onOpenInspector={props.onEvidence}
      />
    </section>
  );
}
