import { useEffect, useMemo, useRef, useState } from 'react';
import { useAui } from '@assistant-ui/react';
import { useConnection, useControlClient, useNotify, useStudioState } from '../lib/use-control';
import { Icon } from '../lib/icons';

interface ComposerProps {
  draft: string;
  onDraft: (text: string) => void;
  running: boolean;
  stopping: boolean;
  onStop: () => void;
  streamOpen: boolean;
  onToggleStream: () => void;
}

interface SlashCommand {
  command: string;
  label: string;
  hint: string;
  prompt?: string;
  action?: 'stop';
}

const SLASH_COMMANDS: readonly SlashCommand[] = [
  { command: '/daily', label: '今日日常与领奖', hint: '推进今日日常、络米足迹「每日」并领奖', prompt: '推进今日日常与络米足迹「每日」可领奖励，并汇报完成情况。' },
  { command: '/quest', label: '推进主线任务', hint: '结合当前主线指引继续推进并检查交付条件', prompt: '推进当前主线任务并按最新画面汇报进度。' },
  { command: '/observe', label: '观察并分析', hint: '刷新游戏画面，给出当前状态与建议动作', prompt: '先观察当前游戏画面，梳理此刻所处场景与最推荐的下一步操作。' },
  { command: '/craft', label: '整理背包与制作', hint: '检查背包材料并推进可执行制作配方', prompt: '打开背包或工作台查看已有材料与未完成制作项，优先推进当前所需道具制作。' },
  { command: '/stop', label: '中止当前目标', hint: '立即停止 Pi 并释放全部键鼠输入', action: 'stop' },
];

const QUICK_CHIPS = [
  { label: '日常与足迹', prompt: '推进今日日常与络米足迹「每日」可领奖励，并汇报完成情况。' },
  { label: '推进主线', prompt: '推进当前主线任务并按最新画面汇报进度。' },
  { label: '观察当前画面', prompt: '观察当前游戏画面，说明当前位置、菜单与可推进项。' },
] as const;

const THINKING_OPTIONS = [
  { value: 'off', label: '关' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
] as const;

function shortModelName(model: string): string {
  const leaf = model.split('/').pop() ?? model;
  return leaf.length > 20 ? `${leaf.slice(0, 18)}…` : leaf;
}

export function Composer({ draft, onDraft, running, stopping, onStop, streamOpen, onToggleStream }: ComposerProps) {
  const client = useControlClient();
  const notify = useNotify();
  const aui = useAui();
  const connection = useConnection();
  const target = useStudioState((state) => state.target);
  const session = useStudioState((state) => state.session_id);
  const planner = useStudioState((state) => state.planner);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [savingThinking, setSavingThinking] = useState(false);

  useEffect(() => {
    if (!textarea.current) return;
    textarea.current.style.height = 'auto';
    textarea.current.style.height = `${Math.min(132, Math.max(42, textarea.current.scrollHeight))}px`;
  }, [draft]);

  const connected = connection === 'online';
  const blocked = !connected ? '控制内核未连接' : !target || !session ? '请先在游戏库附加窗口' : '';
  const currentThinking = planner.thinking_level ?? 'medium';

  const slashQuery = draft.startsWith('/') && !draft.includes('\n') && !draft.includes(' ') ? draft.toLowerCase() : '';
  const slashMatches = useMemo(() => (
    slashQuery && !slashDismissed
      ? SLASH_COMMANDS.filter((item) => item.command.startsWith(slashQuery) || item.label.includes(slashQuery.slice(1)))
      : []
  ), [slashQuery, slashDismissed]);
  const activeSlash = Math.min(slashIndex, Math.max(0, slashMatches.length - 1));

  useEffect(() => {
    setSlashDismissed(false);
    setSlashIndex(0);
  }, [draft]);

  const sendText = (rawText: string) => {
    const text = rawText.trim();
    if (!text) return;
    if (blocked) {
      notify(blocked, 'error');
      return;
    }
    if (running || stopping) return;
    try {
      aui.thread.append({ role: 'user', content: [{ type: 'text', text }] });
      onDraft('');
      textarea.current?.focus();
    } catch (error) {
      notify(error instanceof Error ? error.message : '无法发送消息', 'error');
    }
  };

  const applySlash = (item: SlashCommand) => {
    if (item.action === 'stop') {
      onDraft('');
      if (running && !stopping) onStop();
      return;
    }
    if (item.prompt) {
      onDraft(item.prompt);
      setSlashDismissed(true);
      textarea.current?.focus();
    }
  };

  const switchThinking = async (level: string) => {
    if (savingThinking || running || !connected || level === currentThinking) return;
    setSavingThinking(true);
    try {
      await client.rpc('planner_config', { thinking_level: level }, { timeoutMs: 25_000 });
      notify(`推理深度已切至「${THINKING_OPTIONS.find((item) => item.value === level)?.label ?? level}」`, 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '切换推理深度失败', 'error');
    } finally {
      setSavingThinking(false);
    }
  };

  return (
    <div className="composer-wrap">
      {!running && !draft && !blocked ? (
        <div className="composer-chips" aria-label="快捷目标">
          {QUICK_CHIPS.map((chip) => (
            <button
              key={chip.label}
              type="button"
              className="composer-chip"
              onClick={() => {
                onDraft(chip.prompt);
                textarea.current?.focus();
              }}
            >
              <Icon name="sparkles" size={11} />
              <span>{chip.label}</span>
            </button>
          ))}
        </div>
      ) : null}
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          sendText(draft);
        }}
      >
        {slashMatches.length ? (
          <div className="slash-menu" role="listbox" aria-label="快捷指令">
            {slashMatches.map((item, index) => (
              <button
                key={item.command}
                type="button"
                role="option"
                aria-selected={index === activeSlash}
                className={`slash-item ${index === activeSlash ? 'active' : ''}`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  applySlash(item);
                }}
              >
                <code className="slash-cmd">{item.command}</code>
                <span className="slash-label">{item.label}</span>
                <span className="slash-hint">{item.hint}</span>
              </button>
            ))}
          </div>
        ) : null}
        <textarea
          ref={textarea}
          id="composer-input"
          aria-label="向 Pi 发送目标或指令"
          placeholder={blocked || '输入目标、问题或键入 / 查看快捷指令…'}
          title="Enter 发送 · Shift+Enter 换行 · / 快捷指令"
          rows={2}
          value={draft}
          disabled={!connected}
          onChange={(event) => onDraft(event.target.value)}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={(event) => {
            if (slashMatches.length) {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                setSlashIndex((current) => (current + 1) % slashMatches.length);
                return;
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault();
                setSlashIndex((current) => (current - 1 + slashMatches.length) % slashMatches.length);
                return;
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                setSlashDismissed(true);
                return;
              }
              if ((event.key === 'Tab' || event.key === 'Enter') && !event.shiftKey) {
                event.preventDefault();
                const picked = slashMatches[activeSlash];
                if (picked) applySlash(picked);
                return;
              }
            }
            if (event.key !== 'Enter' || event.shiftKey) return;
            if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return;
            event.preventDefault();
            sendText(draft);
          }}
        />
        <div className="composer-foot">
          <div className="composer-controls">
            <button
              type="button"
              className="btn-xs"
              aria-pressed={streamOpen}
              onClick={onToggleStream}
              title="显示或隐藏 Lumine 2 实时输出流"
            >
              <span className={`dot ${streamOpen ? 'pulse' : ''}`} style={{ color: streamOpen ? 'var(--cyan)' : 'var(--muted)' }} />
              输出流
            </button>
            <div className="thinking-switch" role="group" aria-label="Pi 思考深度" title="调节规划器推理深度（低/关响应最快）">
              <span className="thinking-switch-label">思考</span>
              {THINKING_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={currentThinking === option.value}
                  disabled={!connected || running || savingThinking}
                  onClick={() => void switchThinking(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
          <div className="composer-actions">
            {planner.model ? (
              <span className="composer-model mono" title={`${planner.provider}/${planner.model} (${currentThinking})`}>
                {shortModelName(planner.model)}
              </span>
            ) : null}
            {running || stopping ? (
              <button type="button" className="btn danger" disabled={stopping} onClick={onStop} title="中止 Pi 目标并释放键鼠">
                <Icon name="stop" size={13} /> {stopping ? '中止中…' : '中止'}
              </button>
            ) : (
              <button type="submit" className="btn primary" disabled={!draft.trim() || Boolean(blocked)} title={blocked || '发送给 Pi (Enter)'}>
                发送 <Icon name="arrow-up" size={13} />
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}
