import {
  AuiIf,
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
} from '@assistant-ui/react';
import type {
  DataMessagePartProps,
  ReasoningMessagePartProps,
  TextMessagePartProps,
  ToolCallMessagePartProps,
} from '@assistant-ui/react';
import { Icon } from '../lib/icons';
import type { Approval } from '../lib/types';
import { ApprovalGate } from './ApprovalGate';
import { GenericCard } from './ToolUIs';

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
    <details className="thinking-box">
      <summary>
        <span className={`dot ${running ? 'pulse' : ''}`} style={{ color: running ? 'var(--blue)' : 'var(--muted)' }} />
        <span>思考过程{running ? ' · 流式输出中' : characters ? ` · ${characters} 字` : ''}</span>
        <span className="chev">▾</span>
      </summary>
      <div className="thinking-body">{text || '正在等待模型的思考增量…'}</div>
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

function statusPill(status: ReturnType<typeof useMessageStatus>): { label: string; className: string } {
  if (!status) return { label: '规划器', className: 'pill-tag blue' };
  if (status.type === 'running') return { label: '规划中', className: 'pill-tag blue' };
  if (status.type === 'requires-action') return { label: '待审批', className: 'pill-tag amber' };
  if (status.type === 'incomplete') return { label: status.reason === 'error' ? '请求失败' : '未完成', className: 'pill-tag red' };
  return { label: '已结束', className: 'pill-tag grey' };
}

function useMessageStatus() {
  return useAuiState((state) => state.message.status);
}

function useMessageTime(): string {
  const createdAt = useAuiState((state) => state.message.createdAt);
  try {
    return createdAt.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

function AssistantMessage() {
  const status = useMessageStatus();
  const time = useMessageTime();
  const pill = statusPill(status);
  return (
    <MessagePrimitive.Root className="agent-turn">
      <div className="turn-head">
        <span className="pi-orb sm" aria-hidden="true">π</span>
        <strong>Pi</strong>
        <span className={pill.className}>{pill.label}</span>
        {time ? <time className="mono">{time}</time> : null}
      </div>
      <MessagePrimitive.Parts
        components={{
          Text: AssistantText,
          Reasoning: AssistantReasoning,
          data: { Fallback: DataFallback },
          tools: { Fallback: ToolFallback },
        }}
      />
      <MessagePrimitive.Error>
        <div className="message-error" role="alert">
          <Icon name="alert" size={14} />
          <span>Pi 请求失败。请检查 Provider、模型和本机凭据，或先停止当前目标。</span>
        </div>
      </MessagePrimitive.Error>
    </MessagePrimitive.Root>
  );
}

export function AgentThread({ approval }: { approval: Approval | null }) {
  const approvalRendered = useAuiState((state) =>
    approval
      ? state.thread.messages.some((message) =>
          message.role === 'assistant' &&
          message.parts.some((part) => part.type === 'tool-call' && part.toolCallId === approval.id),
        )
      : true,
  );
  return (
    <ThreadPrimitive.Root className="thread-root">
      <ThreadPrimitive.Viewport className="thread-viewport" autoScroll>
        <AuiIf condition={(state) => state.thread.isEmpty}>
          <div className="thread-empty">
            <span className="pi-orb" aria-hidden="true">π</span>
            <h2>把目标交给 Pi</h2>
            <p>先绑定游戏窗口，再用自然语言描述目标。Pi 会先观察画面；仅建议挡位永远不发送键鼠，审批执行会在此处弹出审批门禁。</p>
            <p className="mono muted">观察画面 → 预设授权 → 推进任务 → Boss 交接</p>
          </div>
        </AuiIf>
        <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage }} />
        {approval && !approvalRendered ? <ApprovalGate approval={approval} /> : null}
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
  );
}
