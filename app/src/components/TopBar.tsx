import { useEffect, useState, type MouseEvent } from 'react';
import { useControlClient, useConnection, useNotify, useStudioState } from '../lib/use-control';
import { useAutonomySwitch } from '../lib/use-autonomy';
import { ownerLabel } from '../lib/normalize';
import {
  closeWindow,
  isTauri,
  isWindowMaximized,
  minimizeWindow,
  startWindowDrag,
  toggleMaximizeWindow,
} from '../lib/native';
import type { LayoutMode } from '../lib/types';
import { Icon } from '../lib/icons';

interface TopBarProps {
  layout: LayoutMode;
  onLayout: (mode: LayoutMode) => void;
  theme: 'dark' | 'light';
  onTheme: () => void;
  onOpenLibrary: () => void;
  logsOpen: boolean;
  onToggleLogs: () => void;
}

export function TopBar({ layout, onLayout, theme, onTheme, onOpenLibrary, logsOpen, onToggleLogs }: TopBarProps) {
  const client = useControlClient();
  const notify = useNotify();
  const connection = useConnection();
  const owner = useStudioState((state) => state.owner);
  const autonomy = useStudioState((state) => state.autonomy);
  const target = useStudioState((state) => state.target);
  const approval = useStudioState((state) => state.approval);
  const agent = useStudioState((state) => state.agent.status);
  const { change: changeAutonomy, changing } = useAutonomySwitch();
  const [stopping, setStopping] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const nativeWindow = isTauri();

  useEffect(() => {
    if (!nativeWindow) return;
    let active = true;
    const sync = () => {
      void isWindowMaximized().then((value) => {
        if (active) setMaximized(value);
      }).catch(() => {});
    };
    sync();
    window.addEventListener('resize', sync);
    return () => {
      active = false;
      window.removeEventListener('resize', sync);
    };
  }, [nativeWindow]);

  const onHeaderMouseDown = (event: MouseEvent<HTMLElement>) => {
    if (!nativeWindow || event.button !== 0) return;
    const el = event.target as HTMLElement | null;
    if (el?.closest('button, input, select, textarea, a, [role="button"]')) return;
    if (event.detail === 2) {
      void toggleMaximizeWindow().then(setMaximized).catch(() => {});
      return;
    }
    void startWindowDrag().catch(() => {});
  };

  const takeover = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await client.stopExecution('玩家接管');
      notify('已撤销在途执行并释放本程序持有的键鼠。', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '接管失败', 'error');
    } finally {
      setStopping(false);
    }
  };

  const armed = owner === 'agent';
  const delegate = () => {
    if (!target) {
      notify('请先在游戏库附加窗口。', 'neutral');
      onOpenLibrary();
      return;
    }
    void changeAutonomy('delegate');
  };

  return (
    <header className="topbar" onMouseDown={onHeaderMouseDown}>
      <div className="brand-cluster">
        <span className="app-icon" aria-hidden="true">✦</span>
        <h1 className="brand-title">Lumine Play Studio</h1>
        <span
          className={`connection-dot ${connection}`}
          title={
            connection === 'online'
              ? '控制内核已连接'
              : connection === 'connecting'
                ? '正在连接控制内核'
                : connection === 'unconfigured'
                  ? '浏览器预览未配置控制内核'
                  : '控制内核离线'
          }
          aria-label={connection === 'online' ? '控制内核已连接' : '控制内核未连接'}
        />
        <button
          type="button"
          className={`window-pill ${target ? 'bound' : ''}`}
          onClick={onOpenLibrary}
          title={target ? '已绑定目标窗口，点击打开游戏库' : '尚未绑定窗口，打开游戏库'}
        >
          <span className="dot" style={{ color: target ? 'var(--green)' : 'var(--muted)' }} />
          <span>{target?.title ?? '未绑定窗口'}</span>
          {target ? (
            <>
              <span className="sep">|</span>
              <span className="mono muted">0x{target.hwnd.toString(16).toUpperCase()}</span>
            </>
          ) : null}
        </button>
      </div>

      <div className="live-island glass" data-state={owner} role="status" aria-live="polite">
        <span className={`dot ${armed || agent === 'running' ? 'pulse' : ''}`} />
        <span>{ownerLabel(owner)}</span>
        {approval ? <span className="pill-tag amber">待审批</span> : null}
      </div>

      <div className="top-right">
        <div className="mode-switch glass-subtle" role="group" aria-label="窗口形态切换">
          <button
            type="button"
            data-layout-btn="studio"
            aria-pressed={layout === 'studio'}
            onClick={() => onLayout('studio')}
            title="完整工作台：包含画布、取证时间轴与配置"
          >
            <Icon name="panel-left" size={13} /> 工作台
          </button>
          <button
            type="button"
            data-layout-btn="overlay"
            aria-pressed={layout === 'overlay'}
            onClick={() => onLayout('overlay')}
            title="贴边浮窗：吸附游戏窗口边缘，内置实时输出流"
          >
            <Icon name="panel-right" size={13} /> 贴边浮窗
          </button>
        </div>

        <div className="autonomy-dial glass-subtle" role="group" aria-label="自主权挡位">
          <button
            type="button"
            data-level="advise"
            aria-pressed={autonomy === 'advise'}
            disabled={changing !== null}
            onClick={() => void changeAutonomy('advise')}
            title="仅观察并给策略建议，零键鼠"
          >
            仅建议
          </button>
          <button
            type="button"
            data-level="approve"
            aria-pressed={autonomy === 'approve'}
            disabled={changing !== null}
            onClick={() => void changeAutonomy('approve')}
            title="每次子目标执行前需审批确认"
          >
            审批执行
          </button>
          <button
            type="button"
            data-level="delegate"
            aria-pressed={autonomy === 'delegate'}
            disabled={changing !== null}
            onClick={delegate}
            title="授予前台键鼠执行权，遇 Boss 自动交接"
          >
            委托托管
          </button>
        </div>

        <button
          type="button"
          className={`kill-btn glass-subtle ${armed ? 'armed' : ''}`}
          title="立即撤销在途推理并释放本程序持有的全部键鼠 (Ctrl+F12)"
          onClick={() => void takeover()}
          disabled={stopping}
        >
          <Icon name="shield" size={14} />
          <span>{armed ? '立即接管' : '接管'}</span>
          <kbd className="kbd">Ctrl+F12</kbd>
        </button>

        <button type="button" className="btn-xs logs-toggle" onClick={onToggleLogs} aria-expanded={logsOpen} aria-controls="pane-logs">
          <Icon name="file" size={13} /> 日志
        </button>

        <button
          type="button"
          className="circle-btn glass-subtle"
          aria-label={theme === 'dark' ? '切换至浅色外观' : '切换至深色外观'}
          title={theme === 'dark' ? '切换至浅色外观（Apple Light Grouped）' : '切换至深色外观（Apple Dark Vibrancy）'}
          onClick={onTheme}
        >
          {theme === 'dark' ? '☀' : '☾'}
        </button>

        {nativeWindow ? (
          <div className="win-controls" role="group" aria-label="窗口控制">
            <button
              type="button"
              className="win-btn"
              aria-label="最小化"
              title="最小化"
              onClick={() => void minimizeWindow()}
            >
              <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
                <path d="M2 6h8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            </button>
            <button
              type="button"
              className="win-btn"
              aria-label={maximized ? '还原窗口' : '最大化'}
              title={maximized ? '还原窗口' : '最大化'}
              onClick={() => void toggleMaximizeWindow().then(setMaximized)}
            >
              {maximized ? (
                <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
                  <rect x="2" y="3.5" width="6.5" height="6.5" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.25" />
                  <path d="M4 3.5V2.6A1.1 1.1 0 0 1 5.1 1.5h4.3a1.1 1.1 0 0 1 1.1 1.1v4.3A1.1 1.1 0 0 1 9.4 8H8.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
                </svg>
              ) : (
                <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
                  <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.3" />
                </svg>
              )}
            </button>
            <button
              type="button"
              className="win-btn close"
              aria-label="关闭窗口"
              title="关闭窗口"
              onClick={() => void closeWindow()}
            >
              <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
                <path d="M2.5 2.5 9.5 9.5M9.5 2.5 2.5 9.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        ) : null}
      </div>
    </header>
  );
}
