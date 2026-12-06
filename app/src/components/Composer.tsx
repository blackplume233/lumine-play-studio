import { useEffect, useRef } from 'react';
import { useAui } from '@assistant-ui/react';
import { useConnection, useNotify, useStudioState } from '../lib/use-control';
import { Icon } from '../lib/icons';

interface ComposerProps {
  draft: string;
  onDraft: (text: string) => void;
  onFocusChange: (active: boolean) => void;
  running: boolean;
  stopping: boolean;
  onStop: () => void;
  streamOpen: boolean;
  onToggleStream: () => void;
}

export function Composer({ draft, onDraft, onFocusChange, running, stopping, onStop, streamOpen, onToggleStream }: ComposerProps) {
  const notify = useNotify();
  const aui = useAui();
  const connection = useConnection();
  const target = useStudioState((state) => state.target);
  const session = useStudioState((state) => state.session_id);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);

  useEffect(() => {
    if (!textarea.current) return;
    textarea.current.style.height = 'auto';
    textarea.current.style.height = `${Math.min(120, Math.max(42, textarea.current.scrollHeight))}px`;
  }, [draft]);

  const connected = connection === 'online';
  const blocked = !connected ? '控制内核未连接' : !target || !session ? '请先在游戏库附加窗口' : '';

  const send = () => {
    const text = draft.trim();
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

  return (
    <div className="composer-wrap">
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
          placeholder={blocked || '输入目标或提问…'}
          title="Enter 发送 · Shift+Enter 换行"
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
        <div className="composer-foot">
          <button
            type="button"
            className="btn-xs"
            aria-pressed={streamOpen}
            onClick={onToggleStream}
            title="显示或隐藏 Lumine 2 实时输出流"
          >
            输出流
          </button>
          {running || stopping ? (
            <button type="button" className="btn danger" disabled={stopping} onClick={onStop} title="中止 Pi 目标并释放键鼠">
              <Icon name="stop" size={13} /> {stopping ? '中止中…' : '中止'}
            </button>
          ) : (
            <button type="submit" className="btn primary" disabled={!draft.trim() || Boolean(blocked)} title={blocked || '发送给 Pi'}>
              发送 <Icon name="arrow-up" size={13} />
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
