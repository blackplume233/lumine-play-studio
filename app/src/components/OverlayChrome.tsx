import { useControlClient, useNotify, useStudioState } from '../lib/use-control';
import { useAutonomySwitch } from '../lib/use-autonomy';
import { autonomyLabel, ownerShort, sashInfo } from '../lib/normalize';
import type { DockSide, LayoutMode } from '../lib/types';

interface OverlayHeaderProps {
  side: DockSide;
  onSide: () => void;
  onCollapse: () => void;
  onStudio: () => void;
  interacting: boolean;
}

export function OverlayHeader({ side, onSide, onCollapse, onStudio, interacting }: OverlayHeaderProps) {
  const client = useControlClient();
  const notify = useNotify();
  const owner = useStudioState((state) => state.owner);
  const autonomy = useStudioState((state) => state.autonomy);
  const approval = useStudioState((state) => state.approval);
  const { change, changing } = useAutonomySwitch();

  const takeover = async () => {
    try {
      await client.stopExecution('玩家在贴边浮窗接管');
      notify('已释放本程序持有的键鼠。', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '接管失败', 'error');
    }
  };

  return (
    <header className="overlay-head" id="overlay-head">
      <div className="ov-row">
        <div className="ov-status" data-state={owner} role="status" aria-live="polite">
          <span className={`dot ${owner === 'agent' ? 'pulse' : ''}`} />
          <span>{owner === 'agent' ? '助手管理中' : owner === 'boss' ? 'Boss 交接' : owner === 'advise' ? '仅建议' : '玩家掌控'}</span>
          {approval ? <span className="pill-tag amber">待审批</span> : null}
        </div>
        <div className="ov-actions">
          <button type="button" className="btn-xs" id="overlay-dock-side" data-testid="overlay-dock-side" onClick={onSide} title="切换贴靠游戏窗口左侧或右侧">
            贴靠{side === 'left' ? '右侧' : '左侧'} ⇄
          </button>
          <button type="button" className="btn-xs" id="overlay-collapse-pill" data-testid="overlay-collapse-pill" onClick={onCollapse} title="折叠为边缘极简胶囊，零遮挡战斗">
            收起
          </button>
          <button type="button" className="btn-xs" id="overlay-to-studio" data-testid="overlay-to-studio" onClick={onStudio} title="切回完整工作台查看回放与时间轴">
            工作台 ⤢
          </button>
        </div>
      </div>
      <div className="ov-row">
        <div className="autonomy-dial" role="group" aria-label="浮窗自主权挡位" style={{ height: 26, padding: 2 }}>
          <button type="button" data-level="advise" aria-pressed={autonomy === 'advise'} disabled={changing !== null} onClick={() => void change('advise')} style={{ height: 20, padding: '0 8px', fontSize: 10.5 }}>仅建议</button>
          <button type="button" data-level="approve" aria-pressed={autonomy === 'approve'} disabled={changing !== null} onClick={() => void change('approve')} style={{ height: 20, padding: '0 8px', fontSize: 10.5 }}>审批</button>
          <button
            type="button"
            data-level="delegate"
            aria-pressed={autonomy === 'delegate'}
            disabled={changing !== null}
            onClick={() => void change('delegate')}
            style={{ height: 20, padding: '0 8px', fontSize: 10.5 }}
            title={autonomy === 'delegate' && owner !== 'agent' ? '再次点击重新授予执行权' : '授予前台键鼠执行权'}
          >
            托管
          </button>
        </div>
        <span className="focus-guard" id="focus-guard" data-interacting={interacting} title="Windows WS_EX_NOACTIVATE：默认不抢游戏焦点；点击输入或审批时自动暂停键鼠">
          ● {interacting ? '交互中 · 暂停键鼠' : '不抢游戏焦点'}
        </span>
        <button type="button" className="btn-xs danger" id="overlay-kill" onClick={() => void takeover()} title="立即撤销在途执行并释放本程序持有的键鼠">
          Ctrl+F12
        </button>
      </div>
      <div className="ov-row">
        <span className="mono muted" style={{ fontSize: 10.5 }}>{autonomyLabel(autonomy)} · {ownerShort(owner)}</span>
        <span className="mono muted" style={{ fontSize: 10.5 }}>浮窗形态 · 失焦自动释放</span>
      </div>
    </header>
  );
}

interface EdgePillProps {
  onExpand: () => void;
  onStudio: () => void;
}

export function EdgePill({ onExpand, onStudio }: EdgePillProps) {
  const client = useControlClient();
  const notify = useNotify();
  const owner = useStudioState((state) => state.owner);
  const sash = useStudioState((state) => state.sash);
  const approval = useStudioState((state) => state.approval);
  const info = sashInfo(sash);

  const takeover = async () => {
    try {
      await client.stopExecution('玩家在边缘胶囊接管');
      notify('已释放本程序持有的键鼠。', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '接管失败', 'error');
    }
  };

  return (
    <div className="edge-pill glass" id="edge-pill" data-testid="edge-pill" role="region" aria-label="贴边极简控制胶囊">
      <span className="ov-status" data-state={owner}>
        <span className={`dot ${owner === 'agent' ? 'pulse' : ''}`} />
        <span className="pill-label">{ownerShort(owner)}</span>
      </span>
      <span className="mono muted" style={{ fontSize: 11 }}>SASH {info.episode}</span>
      {approval ? <span className="pill-tag amber">待审批</span> : null}
      <button type="button" className="btn-xs" id="pill-kill" onClick={() => void takeover()}>Ctrl+F12</button>
      <button type="button" className="btn-xs" id="edge-expand-overlay" data-testid="edge-expand-overlay" onClick={onExpand} style={{ color: 'var(--blue)', borderColor: 'var(--blue-line)' }}>
        展开侧栏
      </button>
      <button type="button" className="btn-xs" id="pill-to-studio" data-testid="pill-to-studio" onClick={onStudio}>工作台 ⤢</button>
    </div>
  );
}

export function layoutDataset(layout: LayoutMode, side: DockSide, pill: boolean): void {
  document.body.dataset.layout = layout;
  document.body.dataset.dock = side;
  document.body.dataset.pill = String(pill);
}
