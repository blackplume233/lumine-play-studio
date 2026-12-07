import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type { ObsState, Replay, ReplaySegment, TimelineItem, Telemetry } from '../lib/types';
import { formatTime, sashInfo } from '../lib/normalize';
import { useControlClient, useNotify, useStudioState } from '../lib/use-control';
import { readNumber, storeNumber } from '../lib/theme';
import { Icon } from '../lib/icons';
import { TimelinePanel } from './TimelinePanel';

interface WorkspaceProps {
  visible: boolean;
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

interface Review {
  session: string | null;
  replay: Replay | null;
  time: number;
  url: string;
  item: TimelineItem | null;
}

interface Playback {
  replay: Replay;
  index: number;
  time: number;
  playing: boolean;
}

interface VideoSeek {
  replay: Replay;
  index: number;
  time: number;
  resume: boolean;
}

function closestSegment(segments: ReplaySegment[], seconds: number): number {
  let nearest = 0;
  let distance = Infinity;
  for (const [index, segment] of segments.entries()) {
    const end = segment.end ?? (segment.duration === undefined ? segments[index + 1]?.start ?? Infinity : segment.start + segment.duration);
    if (seconds >= segment.start && seconds < end) return index;
    const delta = seconds < segment.start ? segment.start - seconds : seconds - end;
    if (delta <= distance) {
      nearest = index;
      distance = delta;
    }
  }
  return nearest;
}

function frameAt(items: TimelineItem[], seconds: number, selected?: TimelineItem) {
  let best: { time: number; item: TimelineItem; url?: string | null; id?: string | number } | null = null;
  for (const item of selected ? [selected] : items) {
    const inputTime = typeof item.raw.frame_elapsed === 'number' ? item.raw.frame_elapsed : item.elapsed;
    const afterTime = typeof item.raw.after_elapsed === 'number' ? item.raw.after_elapsed : item.elapsed;
    if ((item.frame_url || item.frame_id !== undefined) && (selected || inputTime <= seconds) && (!best || inputTime >= best.time)) {
      best = { time: inputTime, url: item.frame_url, id: item.frame_id, item };
    }
    if ((item.after_frame_url || item.after_frame_id !== undefined) && (selected || afterTime <= seconds) && (!best || afterTime >= best.time || selected)) {
      best = { time: afterTime, url: item.after_frame_url, id: item.after_frame_id, item };
    }
  }
  return best;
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

function LivePicture({ streamUrl, evidenceUrl, children }: { streamUrl?: string; evidenceUrl: string; children: ReactNode }) {
  const [attempt, setAttempt] = useState(0);
  const [paintedStream, setPaintedStream] = useState<{ key: string; url: string } | null>(null);
  const [failed, setFailed] = useState('');
  const [poster, setPoster] = useState<{ url: string; key: string } | null>(null);
  const [paintedPoster, setPaintedPoster] = useState('');
  const streamKey = `${streamUrl ?? ''}:${attempt}`;
  const ready = Boolean(streamUrl && paintedStream?.key === streamKey);
  const nextStream = streamUrl && !ready ? { key: streamKey, url: streamUrl } : null;

  useEffect(() => {
    if (!streamUrl || failed !== streamKey) return;
    const timer = window.setTimeout(() => setAttempt((value) => value + 1), 1500);
    return () => window.clearTimeout(timer);
  }, [failed, streamKey, streamUrl]);

  // Fetch one durable frame while warming up or reconnecting. Keep the previous
  // poster painted until its replacement decodes, independently of the stream.
  const posterKey = `${streamKey}:${failed === streamKey}`;
  useEffect(() => {
    if (ready || !evidenceUrl) return;
    setPoster((current) => current?.key === posterKey ? current : { url: evidenceUrl, key: posterKey });
  }, [evidenceUrl, posterKey, ready]);

  return (
    <>
      {!paintedStream && !paintedPoster ? children : null}
      {[paintedPoster, poster?.url !== paintedPoster ? poster?.url : undefined].map((url) => url ? (
        <img
          key={url}
          className="stage-live-image"
          src={url}
          hidden={paintedPoster !== url}
          alt="最近的取证画面"
          onLoad={() => setPaintedPoster(url)}
        />
      ) : null)}
      {[paintedStream, nextStream].map((image) => image ? (
        <img
          key={image.key}
          className="stage-live-image"
          src={image.url}
          hidden={paintedStream?.key !== image.key}
          alt="游戏实时画面"
          onLoad={() => { if (image.key === streamKey) setPaintedStream(image); }}
          onError={() => {
            if (image.key === streamKey) setFailed(streamKey);
            setPaintedStream((current) => current?.key === image.key ? null : current);
          }}
        />
      ) : null)}
    </>
  );
}

const OBS_STATE_LABELS = { starting: '正在启动', running: '运行中', unreachable: '正在重连', offline: '离线' };

function integrityLabel(value: number | undefined) {
  return value === undefined ? '未知' : `0x${value.toString(16).toUpperCase()}`;
}

function ObsWarnings({ obs }: { obs: ObsState }) {
  return (
    <div className="stage-obs-warnings">
      {obs.last_error ? <div className="notice error" role="status"><Icon name="alert" size={14} /><span>{obs.last_error}</span></div> : null}
      {obs.uipi_elevated ? (
        <div className="notice warn" role="status">
          <Icon name="shield" size={14} />
          <span>目标游戏以管理员权限运行，输入和跨权限窗口采集受 UIPI 限制。建议以管理员身份启动 Studio。目标 {integrityLabel(obs.target_integrity)}，OBS {integrityLabel(obs.self_integrity)}。</span>
        </div>
      ) : null}
    </div>
  );
}

export function Workspace(props: WorkspaceProps) {
  const client = useControlClient();
  const notify = useNotify();
  const preview = useStudioState((state) => state.preview);
  const obs = useStudioState((state) => state.obs?.session_id === state.session_id ? state.obs : null);
  const telemetry = useStudioState((state) => state.telemetry);
  const sash = useStudioState((state) => state.sash);
  const target = useStudioState((state) => state.target);
  const session = useStudioState((state) => state.session_id);
  const owner = useStudioState((state) => state.owner);
  const [hud, setHud] = useState(true);
  const [folded, setFolded] = useState(false);
  const [timelineHeight, setTimelineHeight] = useState(() => readNumber('lumine.timelineHeight', 292));
  const [playback, setPlayback] = useState<Playback | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [failedVideo, setFailedVideo] = useState<{ replay: Replay; index: number } | null>(null);
  const [observing, setObserving] = useState(false);
  const workspace = useRef<HTMLElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const pendingSeek = useRef<VideoSeek | null>(null);
  const scrubbing = useRef<{ replay: Replay; resume: boolean } | null>(null);
  const reviewRequest = useRef(0);
  const divider = useRef<HTMLDivElement>(null);

  const live = props.stageMode === 'live';
  const replay = live ? null : props.replay;
  const activeReview = review && (live ? !review.replay && review.session === session : replay && review.replay === replay) ? review : null;
  const activePlayback = playback?.replay === replay ? playback : null;
  const position = activePlayback?.time ?? (replay?.video ? replay.start : replay?.segments[0]?.start ?? replay?.start) ?? 0;
  const playing = activePlayback?.playing ?? false;
  const segmentIndex = activePlayback?.index ?? 0;
  const segments = replay?.segments ?? [];
  const activeSegment = !replay?.video ? segments[segmentIndex] : null;
  const source = replay?.video ?? activeSegment?.url ?? '';
  const base = replay?.video ? replay.start : activeSegment?.start ?? 0;
  const videoError = Boolean(replay && failedVideo?.replay === replay && failedVideo.index === segmentIndex);
  const previewUrl = preview?.url ? client.mediaUrl(preview.url, preview.elapsed) : '';

  const playVideo = (node: HTMLVideoElement) => {
    void node.play().catch((error: unknown) => {
      if (video.current === node && (!(error instanceof DOMException) || error.name !== 'AbortError')) {
        notify(error instanceof Error ? error.message : '无法播放录像', 'error');
      }
    });
  };

  const applySeek = (node: HTMLVideoElement, seek: VideoSeek, start: number) => {
    const duration = Number.isFinite(node.duration) ? node.duration : Infinity;
    node.currentTime = Math.max(0, Math.min(duration, seek.time - start));
    if (seek.resume) playVideo(node);
  };

  const togglePlay = () => {
    const node = video.current;
    if (!node || !replay) return;
    const pending = pendingSeek.current;
    if (pending?.replay === replay && pending.index === segmentIndex) {
      pending.resume = !pending.resume;
      return;
    }
    if (node.paused) playVideo(node);
    else node.pause();
  };

  const seekReplay = (seconds: number, resume: boolean, index = replay?.video ? 0 : closestSegment(segments, seconds)) => {
    if (!replay) return;
    const time = Math.max(0, Math.min(props.total, seconds));
    const seek = { replay, index, time, resume };
    const node = video.current;
    const ready = node && index === segmentIndex && node.readyState > 0;
    setPlayback({ replay, index, time, playing: Boolean(ready && resume && !node.paused) });
    if (ready) {
      pendingSeek.current = null;
      if (!resume) node.pause();
      applySeek(node, seek, base);
    } else {
      pendingSeek.current = seek;
      node?.pause();
    }
  };

  const updatePlayback = (node: HTMLVideoElement, update: Partial<Pick<Playback, 'time' | 'playing'>>) => {
    if (!replay || node !== video.current) return;
    setPlayback((current) => {
      if (node !== video.current || (current?.replay === replay && current.index !== segmentIndex)) return current;
      return { replay, index: segmentIndex, time: position, playing, ...(current?.replay === replay ? current : {}), ...update };
    });
  };

  const moveCursor = (time: number) => {
    ++reviewRequest.current;
    if (live || (replay && !source)) {
      const fallbackUrl = live ? previewUrl : replay?.poster ? client.mediaUrl(replay.poster) : '';
      setReview((current) => current && current.session === session && current.replay === replay
        ? { ...current, time }
        : { session, replay, time, url: fallbackUrl, item: null });
    } else if (replay) {
      const node = video.current;
      if (scrubbing.current?.replay !== replay) {
        const pending = pendingSeek.current;
        scrubbing.current = { replay, resume: pending?.replay === replay ? pending.resume : Boolean(node && !node.paused) };
        pendingSeek.current = null;
        node?.pause();
      }
      setPlayback({ replay, index: segmentIndex, time, playing: false });
    }
  };

  const commitReview = (time: number, selected?: TimelineItem) => {
    const request = ++reviewRequest.current;
    const frame = (selected ? frameAt(props.items, time, selected) : null) ?? frameAt(props.items, time);
    const url = frame?.url ? client.mediaUrl(frame.url) : '';
    const recordedSession = frame?.item.raw.session_id ?? frame?.item.raw.submission_session_id;
    const frameSession = typeof recordedSession === 'string' ? recordedSession : live ? session : null;
    const next = { session, replay, time, url, item: frame?.item ?? null };
    setReview(next);
    if (url || frame?.id === undefined || !frameSession) return;
    void client.rpc<{ blob?: string; url?: string; mimeType?: string }>('session_frame', { session_id: frameSession, frame_id: String(frame.id) }, { timeoutMs: 20_000 })
      .then((image) => {
        if (request !== reviewRequest.current) return;
        const resolved = image.url ? client.mediaUrl(image.url) : image.blob ? `data:${image.mimeType ?? 'image/jpeg'};base64,${image.blob}` : '';
        setReview((current) => current === next ? { ...current, url: resolved } : current);
      }).catch(() => undefined);
  };

  const commitCursor = (time: number) => {
    const resume = scrubbing.current?.replay === replay ? scrubbing.current?.resume : false;
    scrubbing.current = null;
    if (live || (replay && !source)) commitReview(time);
    else seekReplay(time, Boolean(resume));
  };

  const clearReview = () => {
    ++reviewRequest.current;
    setReview(null);
    setPlayback(null);
    pendingSeek.current = null;
    scrubbing.current = null;
  };

  const loadReplay = () => {
    clearReview();
    props.onLoadReplay();
  };

  const goLive = () => {
    clearReview();
    props.onGoLive();
  };

  const observe = async () => {
    if (!session) {
      notify('请先附加游戏窗口', 'error');
      return;
    }
    setObserving(true);
    try {
      await client.rpc('observe_game', { session_id: session }, { timeoutMs: 15_000 });
      notify('已请求观察', 'success');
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

  const item = activeReview?.item ?? (live ? null : props.selected);
  const eventTelemetry = telemetryOf(item);
  const shownTelemetry = eventTelemetry ?? telemetry;
  const evLatency = item ? (item.latency_ms !== null && item.latency_ms !== undefined ? `${Math.round(item.latency_ms)} ms` : Number(item.raw.duration) > 0 ? `${Math.round(Number(item.raw.duration) * 1000)} ms` : null) : null;
  const info = sashInfo(item?.raw.sash && typeof item.raw.sash === 'object' ? item.raw.sash as Record<string, unknown> : sash);
  const posterUrl = replay?.poster ? client.mediaUrl(replay.poster) : '';
  const showingLive = live && !activeReview;
  const captureRunning = obs?.state === 'running';
  const captureLabel = session ? `OBS ${obs?.state ? OBS_STATE_LABELS[obs.state] : '等待启动'}` : '等待画面';
  const emptyReplay = !live && !replay;

  return (
    <section
      ref={workspace}
      id="workspace"
      className={`workspace ${folded ? 'folded' : ''}`}
      style={{ '--timeline-height': `${timelineHeight}px` } as CSSProperties}
      aria-label="游戏画面与任务取证时间轴"
    >
      <article className="stage-card" id="stage-card" aria-label="游戏实况与回放视口">
        {activeReview?.url ? <img key={activeReview.url} src={activeReview.url} alt="历史取证画面" onError={() => {
          setReview((current) => current === activeReview ? { ...current, url: '' } : current);
        }} /> : null}
        {activeReview && !activeReview.url ? <div className="stage-empty"><h3>无取证画面</h3></div> : null}
        {!live && source ? (
          <video
            key={`${source}:${segmentIndex}`}
            ref={video}
            src={client.mediaUrl(source)}
            poster={posterUrl || undefined}
            playsInline
            preload="metadata"
            onClick={togglePlay}
            onLoadedMetadata={(event) => {
              const node = event.currentTarget;
              const seek = pendingSeek.current;
              if (node === video.current && seek && seek.replay === replay && seek.index === segmentIndex) {
                pendingSeek.current = null;
                applySeek(node, seek, base);
              }
            }}
            onPlay={(event) => {
              if (!event.currentTarget.paused) updatePlayback(event.currentTarget, { playing: true });
            }}
            onPause={(event) => {
              if (event.currentTarget.paused) updatePlayback(event.currentTarget, { playing: false });
            }}
            onEnded={(event) => {
              const node = event.currentTarget;
              if (node !== video.current || !node.ended || scrubbing.current?.replay === replay || pendingSeek.current?.replay === replay) return;
              const nextSegment = !replay?.video ? segments[segmentIndex + 1] : null;
              if (nextSegment) seekReplay(nextSegment.start, true, segmentIndex + 1);
              else updatePlayback(node, { playing: false, time: base + node.currentTime });
            }}
            onTimeUpdate={(event) => {
              const node = event.currentTarget;
              if (!node.paused && !node.seeking && scrubbing.current?.replay !== replay) updatePlayback(node, { time: base + node.currentTime });
            }}
            onError={(event) => {
              if (replay && event.currentTarget === video.current) setFailedVideo({ replay, index: segmentIndex });
            }}
            aria-label="历史会话录像"
          />
        ) : null}
        {!live && !activeReview && !source && posterUrl ? <img src={posterUrl} alt="回放海报帧" /> : null}

        {showingLive && props.visible ? (
          <LivePicture key={session ?? ''} streamUrl={obs?.stream_url} evidenceUrl={previewUrl}>
            <div className="stage-empty">
              <div className="stage-empty-inner">
                <span className="stage-empty-icon"><Icon name="monitor" size={26} /></span>
                <h3>{!target ? '未绑定游戏窗口' : !session ? '窗口尚未附加' : '等待游戏画面'}</h3>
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
                    <button type="button" className="btn" onClick={loadReplay} disabled={props.replayLoading} data-testid="stage-load-replay">
                      <Icon name="play" size={14} /> 加载回放
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
          </LivePicture>
        ) : null}

        {!live && emptyReplay ? (
          <div className="stage-empty">
            <div className="stage-empty-inner">
              <span className="stage-empty-icon"><Icon name="play" size={26} /></span>
              <h3>{props.replayLoading ? '正在加载录像…' : '未加载回放'}</h3>
              {props.replayError ? <p>{props.replayError}</p> : null}
              <div className="btn-row" style={{ justifyContent: 'center' }}>
                {session ? (
                  <button type="button" className="btn primary" onClick={loadReplay} disabled={props.replayLoading}>
                    <Icon name="download" size={14} /> 加载回放
                  </button>
                ) : (
                  <button type="button" className="btn primary" onClick={props.onOpenLibrary}>
                    <Icon name="grid" size={14} /> 打开游戏库
                  </button>
                )}
                <button type="button" className="btn" onClick={goLive} data-testid="stage-go-live">
                  <Icon name="monitor" size={14} /> 回到实时
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {!live && source && videoError ? (
          <div className="notice error" style={{ position: 'absolute', bottom: 70, left: 14, right: 14, zIndex: 4 }}>
            <Icon name="alert" size={14} /> 录像无法加载
          </div>
        ) : null}

        {!live && replay && !activeReview && !source && !posterUrl && !props.replayLoading ? (
          <div className="stage-empty">
            <div className="stage-empty-inner">
              <span className="stage-empty-icon"><Icon name="image" size={26} /></span>
              <h3>录像尚未编码</h3>
              <button type="button" className="btn" onClick={goLive}>回到实时</button>
            </div>
          </div>
        ) : null}

        <div className="stage-float-top">
          <span className={`float-pill ${showingLive ? (captureRunning ? 'live' : '') : 'replay'}`}
            title={showingLive && obs?.unique_frames !== undefined ? `不同帧数 ${obs.unique_frames}${obs.frame_hash_changed === undefined ? '' : obs.frame_hash_changed ? ' · 画面有变化' : ' · 未检测到画面变化'}` : undefined}>
            <span className="dot" />
            {activeReview ? `取证 · ${formatTime(activeReview.time)}` : live ? captureLabel : `回放 · ${formatTime(position)}`}
            {showingLive && obs?.capture_backend ? <span className="mono">{obs.capture_backend}</span> : null}
            {showingLive && obs?.fps !== undefined ? <span className="mono">{obs.fps.toFixed(1)} FPS</span> : null}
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
            {live && !activeReview ? (
              <>
                <button type="button" className="float-btn" onClick={() => void observe()} disabled={!session || observing}>
                  {observing ? '观察中…' : '观察一次'}
                </button>
                <button type="button" className="float-btn" onClick={loadReplay} disabled={!session || props.replayLoading} data-testid="stage-load-replay-float">
                  回放
                </button>
              </>
            ) : (
              <button type="button" className="float-btn" onClick={goLive} data-testid="stage-go-live-float">回到实时</button>
            )}
          </div>
          {live && obs && (obs.last_error || obs.uipi_elevated) ? <ObsWarnings obs={obs} /> : null}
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
                onClick={() => seekReplay(segment.start, playing, index)}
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
        currentTime={activeReview?.time ?? (live ? preview?.elapsed ?? 0 : position)}
        selected={props.selected}
        owner={owner}
        replayMode={!live}
        playing={playing}
        folded={folded}
        canPlay={live ? Boolean(session) && !props.replayLoading : Boolean(source) && !videoError}
        canReturnLive={!live || Boolean(activeReview)}
        onFold={setFolded}
        onSelect={(next) => {
          props.onSelect(next);
          if (live || (replay && !source)) commitReview(next.elapsed, next);
          else seekReplay(next.elapsed, playing);
        }}
        onSeek={moveCursor}
        onSeekCommit={commitCursor}
        onPlay={togglePlay}
        onLoadReplay={loadReplay}
        onGoLive={goLive}
        onOpenInspector={props.onEvidence}
      />
    </section>
  );
}
