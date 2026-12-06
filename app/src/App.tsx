import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import {
  useConnection,
  useControlClient,
  useControlError,
  useNotify,
  useStudioState,
  useToasts,
} from './lib/use-control';
import { useTheme, readNumber, storeNumber } from './lib/theme';
import { normalizeReplay, normalizeTimeline } from './lib/normalize';
import type { DockSide, LayoutMode, Replay, TimelineItem } from './lib/types';
import { isTauri, overlayFocus, setWindowMode } from './lib/native';
import { Icon } from './lib/icons';
import { TopBar } from './components/TopBar';
import { MissionPanel } from './components/MissionPanel';
import { LibraryPane } from './components/LibraryPane';
import { LogsPane } from './components/LogsPane';
import { SettingsPane } from './components/SettingsPane';
import { Workspace } from './components/Workspace';
import { Inspector } from './components/Inspector';
import { EdgePill, OverlayHeader } from './components/OverlayChrome';

type Pane = 'chat' | 'library' | 'settings';

const PANES: { id: Pane; label: string; icon: 'chat' | 'grid' | 'settings' }[] = [
  { id: 'chat', label: '任务', icon: 'chat' },
  { id: 'library', label: '游戏库', icon: 'grid' },
  { id: 'settings', label: '环境', icon: 'settings' },
];

function storedLayout(): LayoutMode {
  try {
    const value = localStorage.getItem('lumine.layout');
    return value === 'overlay' || value === 'pill' ? value : 'studio';
  } catch {
    return 'studio';
  }
}

function storedSide(): DockSide {
  try {
    return localStorage.getItem('lumine.dockSide') === 'right' ? 'right' : 'left';
  } catch {
    return 'left';
  }
}

export function App() {
  const client = useControlClient();
  const notify = useNotify();
  const connection = useConnection();
  const connectionError = useControlError();
  const toasts = useToasts();
  const { theme, toggle } = useTheme();
  const target = useStudioState((state) => state.target);
  const currentSession = useStudioState((state) => state.session_id);
  const approval = useStudioState((state) => state.approval);
  const liveTimeline = useStudioState((state) => state.timeline);
  const preview = useStudioState((state) => state.preview);

  const [layout, setLayout] = useState<LayoutMode>(storedLayout);
  const [side, setSide] = useState<DockSide>(storedSide);
  const [pane, setPane] = useState<Pane>('chat');
  const [logsOpen, setLogsOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [selected, setSelected] = useState<TimelineItem | null>(null);
  const [inspector, setInspector] = useState<{ item: TimelineItem; sessionId: string | null } | null>(null);
  const [stageMode, setStageMode] = useState<'live' | 'replay'>('live');
  const [replay, setReplay] = useState<Replay | null>(null);
  const [replaySessionId, setReplaySessionId] = useState<string | null>(null);
  const [replayLoading, setReplayLoading] = useState(false);
  const [replayError, setReplayError] = useState<string | null>(null);
  const replayRequest = useRef(0);
  const [interacting, setInteracting] = useState(false);
  const [leftWidth, setLeftWidth] = useState(() => readNumber('lumine.leftWidth', 422));
  const shell = useRef<HTMLElement>(null);
  const leftDivider = useRef<HTMLDivElement>(null);
  const focusTimer = useRef<number | null>(null);
  const interactingRef = useRef(false);
  const priorApproval = useRef(approval);

  const replayTimeline = useMemo(
    () => (replay ? normalizeTimeline([...replay.events, ...replay.decisions]) : []),
    [replay],
  );
  const items = stageMode === 'replay' && replay ? replayTimeline : liveTimeline;
  const total = useMemo(() => {
    let value = stageMode === 'replay' && replay ? Math.max(replay.duration, replay.start) : preview?.elapsed ?? 0;
    if (stageMode === 'replay' && replay) {
      for (const segment of replay.segments) value = Math.max(value, segment.end ?? segment.start + (segment.duration ?? 0));
    }
    for (const item of items) value = Math.max(value, item.elapsed + item.span);
    return Math.max(1, value);
  }, [items, preview?.elapsed, replay, stageMode]);

  useEffect(() => {
    document.body.classList.toggle('tauri', isTauri());
  }, []);

  useEffect(() => {
    document.body.dataset.layout = layout === 'studio' ? 'studio' : 'overlay';
    document.body.dataset.dock = side;
    document.body.dataset.pill = String(layout === 'pill');
    try {
      localStorage.setItem('lumine.layout', layout);
      localStorage.setItem('lumine.dockSide', side);
    } catch {
      /* local storage can be unavailable */
    }
  }, [layout, side]);

  useEffect(() => {
    if (layout === 'studio') {
      interactingRef.current = false;
      setInteracting(false);
    }
  }, [layout]);

  const handleLayout = (next: LayoutMode) => {
    if (next === layout) return;
    setLayout(next);
    if (next !== 'studio') {
      setPane('chat');
      setLogsOpen(false);
    }
    if (isTauri()) {
      void setWindowMode(next, side, target?.hwnd).catch((error: unknown) => {
        notify(error instanceof Error ? error.message : '切换原生窗口形态失败', 'error');
      });
    }
  };

  const changeSide = () => {
    const next: DockSide = side === 'left' ? 'right' : 'left';
    setSide(next);
    if (layout !== 'studio' && isTauri()) {
      void setWindowMode(layout, next, target?.hwnd).catch((error: unknown) => {
        notify(error instanceof Error ? error.message : '贴靠方向切换失败', 'error');
      });
    }
  };

  const handlePanelFocus = (active: boolean) => {
    if (layout === 'studio') return;
    if (active) {
      if (focusTimer.current !== null) {
        window.clearTimeout(focusTimer.current);
        focusTimer.current = null;
      }
      if (interactingRef.current) return;
      interactingRef.current = true;
      setInteracting(true);
      if (isTauri()) {
        void overlayFocus(true).catch(() => undefined);
        void client.rpc('focus_pause', {}, { timeoutMs: 10_000 }).catch(() => undefined);
      }
      return;
    }
    if (focusTimer.current !== null) window.clearTimeout(focusTimer.current);
    focusTimer.current = window.setTimeout(() => {
      focusTimer.current = null;
      const panel = document.getElementById('left-panel');
      if (panel?.contains(document.activeElement)) return;
      interactingRef.current = false;
      setInteracting(false);
      if (isTauri()) void overlayFocus(false).catch(() => undefined);
    }, 120);
  };

  useEffect(() => {
    if (priorApproval.current && !approval && layout !== 'studio') {
      interactingRef.current = false;
      setInteracting(false);
      if (isTauri()) void overlayFocus(false).catch(() => undefined);
    }
    priorApproval.current = approval;
  }, [approval, layout]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.key !== 'F12' || event.repeat) return;
      event.preventDefault();
      void client.stopExecution('Ctrl+F12 玩家接管').then(
        () => notify('已通过全局热键撤销在途执行并释放全部键鼠。', 'success'),
        (error: unknown) => notify(error instanceof Error ? error.message : 'Ctrl+F12 接管失败', 'error'),
      );
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [client, notify]);

  const loadReplay = async (sessionId?: string) => {
    const sid = sessionId ?? currentSession;
    if (!sid) {
      notify('请附加游戏，或在游戏库选择历史会话。', 'error');
      return;
    }
    const request = ++replayRequest.current;
    setReplay(null);
    setReplaySessionId(null);
    setSelected(null);
    setReplayLoading(true);
    setReplayError(null);
    setStageMode('replay');
    try {
      const raw = await client.rpc<unknown>('session_replay', { session_id: sid }, { timeoutMs: 180_000 });
      if (request !== replayRequest.current) return;
      const data = normalizeReplay(raw);
      setReplay(data);
      setReplaySessionId(sid);
      if (!data.video && !data.segments.length) notify('录像尚未编码，可查看事件取证。');
    } catch (error) {
      if (request !== replayRequest.current) return;
      const message = error instanceof Error ? error.message : '加载回放失败';
      setReplayError(message);
      setStageMode('live');
      notify(message, 'error');
    } finally {
      if (request === replayRequest.current) setReplayLoading(false);
    }
  };

  const openLibraryReplay = (sessionId: string) => {
    handleLayout('studio');
    setPane('chat');
    void loadReplay(sessionId);
  };

  const goLive = () => {
    replayRequest.current += 1;
    setReplayLoading(false);
    setStageMode('live');
    setReplayError(null);
    setSelected(null);
  };

  const openEvidence = (item: TimelineItem) => {
    setSelected(item);
    setInspector({ item, sessionId: stageMode === 'replay' && replay ? replaySessionId : currentSession });
  };

  const openLiveEvidence = (item: TimelineItem) => {
    setInspector({ item, sessionId: currentSession });
  };

  const bindLeftDivider = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const handle = leftDivider.current;
    const host = shell.current;
    if (!handle || !host) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = leftWidth;
    handle.setPointerCapture(event.pointerId);
    handle.classList.add('dragging');
    document.body.classList.add('dragging-layout');
    const move = (moveEvent: PointerEvent) => {
      if (!handle.hasPointerCapture(moveEvent.pointerId)) return;
      const max = Math.max(340, Math.min(540, host.clientWidth - 520));
      const next = Math.round(Math.max(340, Math.min(max, startWidth + (moveEvent.clientX - startX))));
      setLeftWidth(next);
      storeNumber('lumine.leftWidth', next);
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

  const paneBody =
    pane === 'chat' ? (
      <MissionPanel
        key={layout}
        layout={layout}
        draft={draft}
        onDraft={setDraft}
        onEvidence={openLiveEvidence}
        onFocusChange={handlePanelFocus}
      />
    ) : pane === 'library' ? (
      <LibraryPane onOpenChat={() => { goLive(); setPane('chat'); }} onReplay={openLibraryReplay} />
    ) : (
      <SettingsPane onOpenLogs={() => setLogsOpen(true)} />
    );

  const banner =
    connection !== 'online' ? (
      <div className={`connection-banner ${connection === 'offline' || connection === 'unconfigured' ? 'error' : ''}`} role="status">
        <Icon name={connection === 'connecting' ? 'clock' : 'wifi'} size={14} />
        <span>
          {connection === 'unconfigured'
            ? '浏览器预览未连接控制内核'
            : connection === 'connecting'
              ? '正在连接控制内核…'
              : `控制内核离线，正在重连。${connectionError ?? ''}`}
        </span>
      </div>
    ) : null;

  return (
    <>
      <TopBar
        layout={layout === 'studio' ? 'studio' : 'overlay'}
        onLayout={handleLayout}
        theme={theme}
        onTheme={toggle}
        onOpenLibrary={() => setPane('library')}
        logsOpen={logsOpen}
        onToggleLogs={() => setLogsOpen((open) => !open)}
      />
      {layout !== 'studio' ? <div className="overlay-backdrop" aria-hidden="true" /> : null}
      {layout === 'pill' ? <EdgePill onExpand={() => handleLayout('overlay')} onStudio={() => handleLayout('studio')} /> : null}

      <main
        className="shell"
        data-pane={pane}
        ref={shell}
        style={{ '--left-width': `${leftWidth}px` } as CSSProperties}
      >
        <nav className="rail" role="tablist" aria-label="工作台视图" aria-orientation="vertical">
          {PANES.map((entry, index) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              id={`tab-${entry.id}`}
              aria-controls="left-panel"
              aria-selected={pane === entry.id}
              tabIndex={pane === entry.id ? 0 : -1}
              data-pane={entry.id}
              onClick={() => setPane(entry.id)}
              onKeyDown={(event) => {
                const delta = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
                if (!delta) return;
                event.preventDefault();
                const next = PANES[(index + delta + PANES.length) % PANES.length]!.id;
                setPane(next);
                document.getElementById(`tab-${next}`)?.focus();
              }}
            >
              <Icon name={entry.icon} size={17} />
              <span className="rail-label">{entry.label}</span>
            </button>
          ))}
        </nav>

        <aside
          className="panel-card left"
          id="left-panel"
          role={layout === 'studio' ? 'tabpanel' : undefined}
          aria-labelledby={layout === 'studio' ? `tab-${pane}` : undefined}
          onFocusCapture={() => handlePanelFocus(true)}
          onBlurCapture={() => handlePanelFocus(false)}
        >
          {layout !== 'studio' ? (
            <OverlayHeader
              side={side}
              onSide={changeSide}
              onCollapse={() => handleLayout('pill')}
              onStudio={() => handleLayout('studio')}
              interacting={interacting}
            />
          ) : null}
          {banner}
          {paneBody}
        </aside>

        <div
          className="divider"
          id="left-divider"
          hidden={pane !== 'chat'}
          ref={leftDivider}
          role="separator"
          aria-label="调整左栏宽度"
          aria-orientation="vertical"
          aria-valuemin={340}
          aria-valuemax={540}
          aria-valuenow={leftWidth}
          tabIndex={0}
          onPointerDown={bindLeftDivider}
          onKeyDown={(event) => {
            const delta = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0;
            if (!delta) return;
            event.preventDefault();
            const next = Math.max(340, Math.min(540, leftWidth + delta));
            setLeftWidth(next);
            storeNumber('lumine.leftWidth', next);
          }}
        />

        <Workspace
          onOpenLibrary={() => setPane('library')}
          onEvidence={openEvidence}
          selected={selected}
          onSelect={setSelected}
          items={items}
          total={total}
          replay={replay}
          replayLoading={replayLoading}
          replayError={replayError}
          stageMode={stageMode}
          onLoadReplay={() => void loadReplay()}
          onGoLive={goLive}
        />
      </main>

      {logsOpen ? <LogsPane onClose={() => setLogsOpen(false)} /> : null}

      <Inspector
        item={inspector?.item ?? null}
        sessionId={inspector?.sessionId ?? null}
        onClose={() => setInspector(null)}
      />

      {toasts.length ? (
        <div className="toast-stack" aria-live="polite">
          {toasts.map((toast) => (
            <output
              key={toast.id}
              className={`toast glass ${toast.tone}`}
              role={toast.tone === 'error' ? 'alert' : 'status'}
              onClick={() => client.dismissToast(toast.id)}
              title="点击关闭"
            >
              {toast.text}
            </output>
          ))}
        </div>
      ) : null}
    </>
  );
}
