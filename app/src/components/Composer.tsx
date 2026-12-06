import { useEffect, useMemo, useRef, useState } from 'react';
import { useAui, useAuiState } from '@assistant-ui/react';
import { useConnection, useControlClient, useNotify, useStudioState } from '../lib/use-control';
import { autonomyLabel } from '../lib/normalize';
import { Icon } from '../lib/icons';
import type { PlannerCatalogModel, PlannerCatalogResponse } from '../lib/types';

interface ComposerProps {
  draft: string;
  onDraft: (text: string) => void;
  onFocusChange: (active: boolean) => void;
}

export function Composer({ draft, onDraft, onFocusChange }: ComposerProps) {
  const client = useControlClient();
  const notify = useNotify();
  const aui = useAui();
  const connection = useConnection();
  const running = useAuiState((state) => state.thread.isRunning);
  const target = useStudioState((state) => state.target);
  const session = useStudioState((state) => state.session_id);
  const autonomy = useStudioState((state) => state.autonomy);
  const owner = useStudioState((state) => state.owner);
  const approval = useStudioState((state) => state.approval);
  const planner = useStudioState((state) => state.planner);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const [catalog, setCatalog] = useState<PlannerCatalogModel[]>([]);
  const [recommended, setRecommended] = useState<PlannerCatalogResponse['recommended']>(null);
  const [switchingModel, setSwitchingModel] = useState(false);

  useEffect(() => {
    if (!textarea.current) return;
    textarea.current.style.height = 'auto';
    textarea.current.style.height = `${Math.min(120, Math.max(42, textarea.current.scrollHeight))}px`;
  }, [draft]);

  const connected = connection === 'online';

  useEffect(() => {
    if (!connected) return;
    let active = true;
    void client
      .rpc<PlannerCatalogResponse>('planner_models', {}, { timeoutMs: 15_000 })
      .then((response) => {
        if (!active) return;
        setCatalog(Array.isArray(response?.models) ? response.models : []);
        setRecommended(response?.recommended ?? null);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [connected, client]);

  const currentModelKey = planner.provider && planner.model ? `${planner.provider}::${planner.model}` : '';
  const activeCatalogEntry = useMemo(() => {
    if (planner.provider && planner.model) {
      return catalog.find((item) => item.provider === planner.provider && item.id === planner.model) ?? null;
    }
    if (recommended) {
      return catalog.find((item) => item.provider === recommended.provider && item.id === recommended.model) ?? null;
    }
    return null;
  }, [catalog, planner.provider, planner.model, recommended]);

  const activeHasVision = activeCatalogEntry ? activeCatalogEntry.image : planner.image;

  const switchPlannerModel = async (value: string) => {
    if (!connected || !value || running || switchingModel) return;
    const [nextProvider, nextModel] = value.split('::');
    if (!nextProvider || !nextModel) return;
    setSwitchingModel(true);
    try {
      const res = await client.rpc<{ image?: boolean }>('planner_config', { provider: nextProvider, model: nextModel }, { timeoutMs: 25_000 });
      notify(
        `已切换规划模型：${nextProvider}/${nextModel}${res?.image ? ' · 视觉 ✓' : ' · 仅文本'}`,
        res?.image ? 'success' : 'neutral',
      );
    } catch (error) {
      notify(error instanceof Error ? error.message : '切换规划模型失败', 'error');
    } finally {
      setSwitchingModel(false);
    }
  };
  const ready = connected && Boolean(target) && Boolean(session);
  const hint = !connected
    ? connection === 'unconfigured'
      ? '浏览器预览未连接控制内核'
      : '控制内核离线，正在重连'
    : !target
      ? '先绑定游戏窗口'
      : !session
        ? '窗口已找到，先附加游戏会话'
        : approval
          ? '等待审批门禁'
          : running
            ? 'Pi 正在执行 · 用「我来玩」立即接管'
            : 'Enter 发送 · Shift+Enter 换行 · 中文输入法安全';

  const send = () => {
    const text = draft.trim();
    if (!text) return;
    if (!ready) {
      notify(hint, 'error');
      return;
    }
    if (running) {
      notify('Pi 正在执行，请先停止或使用「我来玩」立即接管。', 'error');
      return;
    }
    try {
      aui.thread.append({ role: 'user', content: [{ type: 'text', text }] });
      onDraft('');
      textarea.current?.focus();
    } catch (error) {
      notify(error instanceof Error ? error.message : '无法发送消息', 'error');
    }
  };

  const observe = async () => {
    if (!ready || !session) {
      notify('请先绑定并附加游戏窗口。', 'error');
      return;
    }
    try {
      const result = await client.rpc<Record<string, unknown>>('observe_game', { session_id: session }, { timeoutMs: 15_000 });
      const frame = result.frame_id !== undefined ? `#F-${String(result.frame_id)}` : '';
      notify(`已观察当前画面${frame ? ` ${frame}` : ''}，零键鼠发送。`, 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '观察失败', 'error');
    }
  };

  const takeover = async () => {
    try {
      await client.stopExecution('玩家接管');
      notify('已接管：撤销在途执行并释放本程序持有的键鼠。', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '接管失败', 'error');
    }
  };

  const handoff = async () => {
    try {
      await client.rpc('request_handoff', { reason: '玩家通过工作台请求接管' }, { timeoutMs: 15_000 });
      notify('已请求交接，等待执行端释放输入。', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '交接失败', 'error');
    }
  };

  const fill = (text: string) => {
    onDraft(text);
    textarea.current?.focus();
  };

  return (
    <div className="composer-wrap">
      <div className="quick-bar" aria-label="快捷意图">
        <button type="button" onClick={() => void observe()} disabled={!ready}>
          <Icon name="eye" size={12} /> 看画面
        </button>
        <button type="button" onClick={() => void takeover()} disabled={!connected}>
          <Icon name="shield" size={12} /> 我来玩
        </button>
        <button type="button" onClick={() => void handoff()} disabled={!ready}>
          <Icon name="pause" size={12} /> 请求交接
        </button>
        <button type="button" onClick={() => fill('基于最新画面继续刚才的目标。')} disabled={!ready}>
          继续目标
        </button>
      </div>
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <textarea
          ref={textarea}
          id="composer-input"
          aria-label="向 Pi 发送目标或指令"
          placeholder="输入目标、要求建议，或说“我来玩”…（Enter 发送，Shift+Enter 换行）"
          rows={2}
          value={draft}
          disabled={!connected}
          onFocus={() => onFocusChange(true)}
          onBlur={() => onFocusChange(false)}
          onChange={(event) => onDraft(event.target.value)}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey) return;
            if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return;
            event.preventDefault();
            send();
          }}
        />
        <div className="composer-model-bar" aria-label="规划模型选择">
          <Icon name="sparkles" size={12} />
          <select
            className="composer-model-select"
            aria-label="选择 Pi 规划模型"
            value={currentModelKey}
            disabled={!connected || running || switchingModel || catalog.length === 0}
            onChange={(event) => void switchPlannerModel(event.target.value)}
          >
            <option value="">
              {recommended
                ? `自动推荐 · ${recommended.provider}/${recommended.model}（视觉 ✓）`
                : planner.provider && planner.model
                  ? `${planner.provider}/${planner.model}`
                  : catalog.length
                    ? `选择规划模型（${catalog.length} 个可用）`
                    : '未发现可用规划模型'}
            </option>
            {catalog.map((item) => (
              <option key={`${item.provider}::${item.id}`} value={`${item.provider}::${item.id}`}>
                {item.source === 'omp' ? '[omp] ' : '[pi] '}
                {item.provider} / {item.name || item.id} · {item.image ? '视觉 ✓' : '仅文本'}
              </option>
            ))}
          </select>
          {activeHasVision === true ? (
            <span className="pill-tag green">视觉 ✓</span>
          ) : activeHasVision === false ? (
            <span className="pill-tag amber" title="当前模型不支持看游戏画面，请选择带「视觉 ✓」的模型">仅文本</span>
          ) : null}
        </div>
        <div className="composer-foot">
          <span className="ctx-chip">
            <span className="dot" style={{ color: owner === 'agent' ? 'var(--green)' : owner === 'boss' ? 'var(--red)' : 'var(--amber)' }} />
            {autonomyLabel(autonomy)} · {owner === 'agent' ? '30Hz 执行' : '零键鼠'}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="composer-hint">{hint}</span>
            <button
              type="submit"
              className="btn primary"
              disabled={!draft.trim() || !ready || running}
              aria-label="发送给 Pi"
              title={running ? 'Pi 正在执行，请先停止' : '发送给 Pi'}
            >
              发送 <Icon name="arrow-up" size={13} />
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
