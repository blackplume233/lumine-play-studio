import {
  AuiIf,
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
} from '@assistant-ui/react';
import { useMemo, useState } from 'react';
import type {
  DataMessagePartProps,
  MessageStatus,
  ReasoningMessagePartProps,
  TextMessagePartProps,
  ToolCallMessagePartProps,
} from '@assistant-ui/react';
import { Icon } from '../lib/icons';
import { isRecordValue } from '../lib/normalize';
import { useRunTrace, useStudioState } from '../lib/use-control';
import { buildExternalTurns, stoppedMotorIds } from '../lib/trace';
import type { Approval, TimelineItem } from '../lib/types';
import { ApprovalGate } from './ApprovalGate';
import { ExternalTurns } from './ExternalTurns';
import { ThreadTraceContext } from './SashStepFeed';
import { GenericCard } from './ToolUIs';

const EMPTY_SUGGESTIONS = [
  { label: '推进今日日常与足迹', prompt: '推进今日日常与络米足迹「每日」可领奖励，并汇报完成情况。' },
  { label: '继续当前主线任务', prompt: '推进当前主线任务并按最新画面汇报进度。' },
  { label: '观察并评估下一步', prompt: '先观察当前游戏画面，梳理此刻所处场景与最推荐的下一步操作。' },
] as const;

function BubbleText({ text }: TextMessagePartProps) {
  return <>{text}</>;
}

function AssistantText({ text }: TextMessagePartProps) {
  return <div className="agent-text" style={{ whiteSpace: 'pre-wrap' }}>{text}</div>;
}

function AssistantReasoning({ text, status }: ReasoningMessagePartProps) {
  const running = status?.type === 'running';
  const characters = text.trim().length;
  return (
    <details className="thinking-box" open={running}>
      <summary>
        <span className={`dot ${running ? 'pulse' : ''}`} style={{ color: running ? 'var(--blue)' : 'var(--muted)' }} />
        <span>{running ? 'Pi 正在规划思考…' : characters ? `思考过程 · ${characters} 字` : '思考过程'}</span>
        <span className="chev">▾</span>
      </summary>
      <div className="thinking-body">{text}</div>
    </details>
  );
}

function DataFallback(_props: DataMessagePartProps) {
  return null;
}

function ToolFallback(props: ToolCallMessagePartProps) {
  return <GenericCard {...props} />;
}

function UserMessage() {
  return (
    <MessagePrimitive.Root className="user-msg">
      <MessagePrimitive.Parts components={{ Text: BubbleText }} />
    </MessagePrimitive.Root>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  if (!text.trim()) return null;
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => undefined);
  };
  return (
    <button type="button" className="turn-copy-btn" onClick={copy} title="复制回复内容">
      <Icon name={copied ? 'check' : 'file'} size={11} />
      <span>{copied ? '已复制' : '复制'}</span>
    </button>
  );
}

function statusPill(status: MessageStatus | undefined): { label: string; className: string } {
  if (!status) return { label: '规划器', className: 'pill-tag blue' };
  if (status.type === 'running') return { label: '规划中', className: 'pill-tag blue' };
  if (status.type === 'requires-action') return { label: '待审批', className: 'pill-tag amber' };
  if (status.type === 'incomplete') return { label: status.reason === 'error' ? '请求失败' : '未完成', className: 'pill-tag red' };
  return { label: '已结束', className: 'pill-tag grey' };
}

function useMessageStatus() {
  return useAuiState((state) => state.message.status);
}

function useMessageText(): string {
  return useAuiState((state) => state.message.parts
    .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n\n'));
}

function useMessageTime(): string {
  const createdAt = useAuiState((state) => state.message.createdAt);
  try {
    return createdAt.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

function runError(status: MessageStatus | undefined): string | undefined {
  if (status?.type !== 'incomplete' || status.reason !== 'error') return;
  const { error } = status;
  const detail = typeof error === 'string' ? error : isRecordValue(error) && typeof error.message === 'string' ? error.message : '';
  const message = detail.trim();
  return message && message !== 'Run failed' ? message : undefined;
}

function ErrorNotice({ message }: { message: string }) {
  return (
    <div className="message-error" role="alert">
      <Icon name="alert" size={14} />
      <span>{message}</span>
    </div>
  );
}

function AssistantMessage() {
  const status = useMessageStatus();
  const time = useMessageTime();
  const fullText = useMessageText();
  const pill = statusPill(status);
  const latest = useAuiState((state) => state.thread.messages.at(-1)?.id === state.message.id);
  const agentError = useStudioState((state) => state.agent.error);
  const running = status?.type === 'running';
  const failed = status?.type === 'incomplete' && status.reason === 'error';
  return (
    <MessagePrimitive.Root className={`agent-turn ${running ? 'running' : ''}`}>
      <div className="turn-head">
        <span className={`pi-orb sm ${running ? 'live' : ''}`} aria-hidden="true">π</span>
        <strong>Pi</strong>
        <span className={pill.className}>{pill.label}</span>
        <div className="turn-head-right">
          {!running && fullText ? <CopyButton text={fullText} /> : null}
          {time ? <time className="mono">{time}</time> : null}
        </div>
      </div>
      <div className="turn-rail">
        <MessagePrimitive.Parts
          components={{
            Text: AssistantText,
            Reasoning: AssistantReasoning,
            data: { Fallback: DataFallback },
            tools: { Fallback: ToolFallback },
          }}
        />
        {failed ? <ErrorNotice message={runError(status) || (latest && agentError) || 'Pi 请求失败，请检查规划模型配置。'} /> : null}
      </div>
    </MessagePrimitive.Root>
  );
}

export function AgentThread({ approval, onEvidence, onPickPrompt }: {
  approval: Approval | null;
  onEvidence: (item: TimelineItem) => void;
  onPickPrompt?: (prompt: string) => void;
}) {
  const agent = useStudioState((state) => state.agent);
  const agentError = agent.error;
  const sessionId = useStudioState((state) => state.session_id);
  const timeline = useRunTrace();
  const externalTurns = useMemo(() => buildExternalTurns(timeline, agent, sessionId), [timeline, agent, sessionId]);
  const stoppedMotors = useMemo(() => stoppedMotorIds(timeline), [timeline]);
  const trace = useMemo(() => ({ timeline, stoppedMotors, sessionId, onEvidence }), [timeline, stoppedMotors, sessionId, onEvidence]);
  const externalOwnsError = externalTurns.some((turn) => turn.runId === agent.run_id && Boolean(turn.error));
  const lastMessageFailed = useAuiState((state) => {
    const message = state.thread.messages.at(-1);
    return message?.role === 'assistant' && message.status?.type === 'incomplete' && message.status.reason === 'error';
  });
  const approvalRendered = useAuiState((state) =>
    approval
      ? state.thread.messages.some((message) =>
          message.role === 'assistant' &&
          message.parts.some((part) => part.type === 'tool-call' && part.toolCallId === approval.id),
        )
      : true,
  );
  return (
    <ThreadTraceContext.Provider value={trace}>
      <ThreadPrimitive.Root className="thread-root">
        <ThreadPrimitive.Viewport className="thread-viewport" autoScroll>
          <AuiIf condition={(state) => state.thread.isEmpty && externalTurns.length === 0}>
            <div className="thread-empty">
              <span className="pi-orb" aria-hidden="true">π</span>
              <h2>把游戏目标交给 Pi</h2>
              <p className="thread-empty-sub">大脑拆解规划 · Lumine 2 实时视觉操作 · 全程截图与操作存证</p>
              {onPickPrompt ? (
                <div className="empty-prompts">
                  {EMPTY_SUGGESTIONS.map((item) => (
                    <button key={item.label} type="button" className="empty-prompt-btn" onClick={() => onPickPrompt(item.prompt)}>
                      <Icon name="sparkles" size={12} />
                      <span>{item.label}</span>
                      <Icon name="arrow-right" size={12} className="muted" />
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </AuiIf>
          <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage }} />
          <ExternalTurns turns={externalTurns} sessionId={sessionId} onEvidence={onEvidence} />
          {agentError && !lastMessageFailed && !externalOwnsError ? <ErrorNotice message={agentError} /> : null}
          {approval && !approvalRendered ? <ApprovalGate key={approval.id} approval={approval} /> : null}
        </ThreadPrimitive.Viewport>
        <ThreadPrimitive.ScrollToBottom className="scroll-bottom-btn" title="回到底部">
          <Icon name="chevron-down" size={14} />
          <span>最新进度</span>
        </ThreadPrimitive.ScrollToBottom>
      </ThreadPrimitive.Root>
    </ThreadTraceContext.Provider>
  );
}
