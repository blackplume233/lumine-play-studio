import type { ReactNode } from 'react';
import { makeAssistantToolUI } from '@assistant-ui/react';
import type { ToolCallMessagePartProps } from '@assistant-ui/react';
import { useMediaUrl, useStudioState } from '../lib/use-control';
import { isRecordValue } from '../lib/normalize';
import { durationMsOf, sentReceiptCount } from '../lib/trace';
import { Icon } from '../lib/icons';
import { ApprovalGate } from './ApprovalGate';
import { LiveSashStepFeed } from './SashStepFeed';

type AnyProps = ToolCallMessagePartProps<Record<string, unknown>, unknown>;

function recordOf(value: unknown): Record<string, unknown> {
  if (isRecordValue(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isRecordValue(parsed)) return parsed;
      if (typeof parsed === 'string') return { message: parsed };
    } catch {
      if (value.trim()) return { message: value };
    }
  }
  return {};
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join(', ');
  return '';
}

function isSoftSentWarning(result: Record<string, unknown>): boolean {
  return result.input_sent === true && (
    result.code === 'action_unverified'
    || result.code === 'frame_unavailable'
    || Boolean(result.after_frame_error)
  );
}

function statusOf(props: AnyProps, result: Record<string, unknown>): { label: string; className: string } {
  if (props.status?.type === 'requires-action') return { label: '待审批', className: 'pill-tag amber' };
  if (isSoftSentWarning(result)) return { label: '已发送 · 待核对', className: 'pill-tag amber' };
  if (props.status?.type === 'incomplete' || props.isError || result.error) return { label: '✕ 失败', className: 'pill-tag red' };
  if (props.status?.type === 'running' || (result.message && !props.result)) return { label: '● 运行中', className: 'pill-tag cyan' };
  if (props.result !== undefined) return { label: props.toolName === 'start_motor' ? '✓ 已启动' : '✓ 已完成', className: 'pill-tag green' };
  return { label: '等待回报', className: 'pill-tag grey' };
}

function msOf(record: Record<string, unknown>): string | null {
  const explicit = Number(record.latency_ms ?? record.latencyMs ?? record.elapsed_ms);
  if (Number.isFinite(explicit) && explicit > 0) return `${Math.round(explicit)} ms`;
  const duration = durationMsOf(record);
  return duration === undefined ? null : `${Math.round(duration)} ms`;
}

function CompactToolShell({
  props,
  result,
  summaryText,
  badge,
  error,
  children,
}: {
  props: AnyProps;
  result: Record<string, unknown>;
  summaryText: string;
  badge?: string;
  error?: string;
  children: ReactNode;
}) {
  const status = statusOf(props, result);
  const softWarn = isSoftSentWarning(result);
  const hardError = Boolean(error) && !softWarn;
  const running = props.status?.type === 'running';
  const duration = msOf(result);
  return (
    <details className={`tool-card compact ${hardError ? 'error' : ''}`} open={hardError || running}>
      <summary className="tool-summary-row">
        <span className={`tool-dot ${softWarn ? 'amber' : hardError ? 'red' : running ? 'cyan pulse' : 'green'}`} aria-hidden="true" />
        <span className="tool-name">{props.toolName}</span>
        {badge ? <span className="scope-tag mono">{badge}</span> : null}
        <span className="tool-inline-summary" title={error || summaryText}>{error || summaryText}</span>
        <span className="tool-inline-right">
          {duration ? <span className="mono muted">{duration}</span> : null}
          <span className={status.className}>{status.label}</span>
          <span className="tool-chev" aria-hidden="true">▾</span>
        </span>
      </summary>
      <div className="tool-compact-detail">{children}</div>
    </details>
  );
}

function ToolShell({
  props,
  result,
  children,
  foot,
  error,
  steps,
}: {
  props: AnyProps;
  result: Record<string, unknown>;
  children: ReactNode;
  foot?: ReactNode;
  error?: string;
  steps?: ReactNode;
}) {
  const status = statusOf(props, result);
  const softWarn = isSoftSentWarning(result);
  const hardError = Boolean(error) && !softWarn;
  return (
    <div className={`tool-card ${hardError ? 'error' : ''}`}>
      <div className="tool-head">
        <span className="tool-name">{props.toolName}</span>
        <span className={status.className}>{status.label}</span>
        {msOf(result) ? <span className="tool-meta">{msOf(result)}</span> : null}
      </div>
      <div className="tool-body">{children}</div>
      {steps}
      {foot ? <div className="tool-foot">{foot}</div> : null}
    </div>
  );
}

function Thumb({ url, alt }: { url: string; alt: string }) {
  return <img className="tool-thumb" src={url} alt={alt} loading="lazy" />;
}

function ObserveCard(props: AnyProps) {
  const mediaUrl = useMediaUrl();
  const result = recordOf(props.result);
  const error = textOf(result.error) || (props.isError ? textOf(props.result) : '');
  const rawUrl = textOf(result.url ?? result.frame_url ?? result.image_url);
  const imageUrl = rawUrl ? mediaUrl(rawUrl, textOf(result.frame_id ?? result.elapsed)) : '';
  const frame = textOf(result.frame_id ?? result.frame);
  const dimensions = [result.width, result.height].every((value) => Number.isFinite(Number(value))) && result.width
    ? `${result.width}×${result.height}`
    : '';
  const frameAge = Number(result.frame_age_ms);
  const age = Number.isFinite(frameAge) && frameAge >= 0 ? `${Math.round(frameAge)}ms` : '';
  const summary = [frame ? `#F-${frame}` : '', dimensions, age ? `帧龄 ${age}` : '', '键鼠 0'].filter(Boolean).join(' · ') || '观察游戏画面';
  return (
    <CompactToolShell props={props} result={result} badge={frame ? `#F-${frame}` : undefined} summaryText={textOf(result.title) || summary} error={error}>
      <div className={`tool-body ${imageUrl ? '' : 'no-thumb'}`} style={{ padding: 0 }}>
        {imageUrl ? <Thumb url={imageUrl} alt="游戏窗口采集帧" /> : null}
        <div className="tool-detail">
          <p>{textOf(result.title) || (error ? '未能获取游戏画面' : '最新游戏画面')}</p>
          <p className="mono sub">{summary}</p>
          {error ? <p className="sub" style={{ color: 'var(--red)' }}>{error}</p> : null}
        </div>
      </div>
    </CompactToolShell>
  );
}

function PerformActionCard(props: AnyProps) {
  const args = isRecordValue(props.args) ? props.args : {};
  const result = recordOf(props.result);
  const error = textOf(result.error) || (props.isError ? textOf(props.result) : '');
  const decomposed = isRecordValue(result.decomposed) ? result.decomposed : null;
  const rawActions = Array.isArray(args.actions) ? args.actions : Array.isArray(decomposed?.actions) ? decomposed.actions : [];
  const actionsList = rawActions.map((item) => (isRecordValue(item) ? textOf(item.action) : textOf(item))).filter(Boolean);
  const actionLabel = actionsList.length ? actionsList.join(' → ') : (textOf(args.action) || textOf(result.action) || '语义动作');
  const keyBadge = textOf(decomposed?.key ?? (args.choice !== undefined ? `#${args.choice}` : ''));
  const badge = keyBadge || (actionsList.length ? `${actionsList.length} 步连发` : undefined);
  const summaryText = error || textOf(result.message) || actionLabel;
  return (
    <CompactToolShell props={props} result={result} badge={badge} summaryText={actionLabel === summaryText ? actionLabel : `${actionLabel} · ${summaryText}`} error={error}>
      <div className="tool-detail">
        <p>{actionLabel}</p>
        <pre className="code-block">{JSON.stringify({ args, result }, null, 2)}</pre>
      </div>
    </CompactToolShell>
  );
}

function UiClickCard(props: AnyProps) {
  const args = isRecordValue(props.args) ? props.args : {};
  const result = recordOf(props.result);
  const error = textOf(result.error) || (props.isError ? textOf(props.result) : '');
  const target = isRecordValue(args.target) ? args.target : args;
  const x = Number(target.x);
  const y = Number(target.y);
  const coords = Number.isFinite(x) && Number.isFinite(y) ? `(${Math.round(x)}, ${Math.round(y)})` : '';
  const button = textOf(args.button) || 'left';
  const summary = error || (result.input_sent ? `已点击 ${coords}` : coords || '界面点击');
  return (
    <CompactToolShell props={props} result={result} badge={coords ? `${button} ${coords}` : button} summaryText={summary} error={error}>
      <div className="tool-detail">
        <p>{summary}</p>
        <pre className="code-block">{JSON.stringify({ args, result }, null, 2)}</pre>
      </div>
    </CompactToolShell>
  );
}

function GoalCheckpointCard(props: AnyProps) {
  const args = isRecordValue(props.args) ? props.args : {};
  const result = recordOf(props.result);
  const error = textOf(result.error) || (props.isError ? textOf(props.result) : '');
  const finish = textOf(args.finish ?? result.status);
  const summary = textOf(args.summary ?? result.summary) || '更新目标检查点';
  return (
    <CompactToolShell props={props} result={result} badge={finish || 'checkpoint'} summaryText={summary} error={error}>
      <div className="tool-detail">
        <p>{summary}</p>
        <pre className="code-block">{JSON.stringify({ args, result }, null, 2)}</pre>
      </div>
    </CompactToolShell>
  );
}

function ExecuteCard(props: AnyProps) {
  const approval = useStudioState((state) => state.approval);
  const args = isRecordValue(props.args) ? props.args : {};
  const result = recordOf(props.result);
  const error = textOf(result.error) || (props.isError ? textOf(props.result) : '');
  const instruction = textOf(args.instruction) || textOf(result.instruction);
  const pending = approval && approval.id === props.toolCallId;
  const receipts = Array.isArray(result.slices) ? result.slices : [];
  const slices = receipts.length;
  const sent = sentReceiptCount(receipts);
  const inputSent = Boolean(result.input_sent);
  const softWarn = isSoftSentWarning(result);
  const sash = isRecordValue(result.sash) ? result.sash : null;
  const pendingResult = props.result === undefined && props.status?.type !== 'incomplete' && props.status?.type !== 'requires-action';
  return (
    <>
      <ToolShell
        props={props}
        result={result}
        error={error}
        steps={<LiveSashStepFeed name={props.toolName} toolCallId={props.toolCallId} result={result} pending={pendingResult} />}
        foot={
          <>
            <span>{slices ? `SendInput ${sent}/${slices}` : inputSent ? '已发送键鼠' : '尚未发送键鼠'}</span>
            {textOf(result.request_id) ? <span className="mono">REQ {textOf(result.request_id).slice(0, 8)}</span> : null}
          </>
        }
      >
        <div className="tool-detail no-thumb" style={{ gridColumn: '1 / -1' }}>
          <p>{instruction || '短时目标'}</p>
          <p className="mono sub">
            {[
              slices ? `${slices} 条切片回执` : '',
              sash ? `SASH ${textOf(sash.episode ?? sash.episode_index ?? '') || '—'}` : '',
              softWarn ? '已发送 · 待核对' : error ? '执行失败' : inputSent ? '键鼠已发送' : '零键鼠',
            ].filter(Boolean).join(' · ') || '等待执行端回报'}
          </p>
          {error ? <p className="sub" style={{ color: softWarn ? 'var(--amber)' : 'var(--red)' }}>{error}</p> : null}
        </div>
      </ToolShell>
      {pending ? <ApprovalGate key={approval.id} approval={approval} /> : null}
      {!pending && props.status?.type === 'requires-action' && !approval ? (
        <div className="notice warn" style={{ marginTop: 6 }}>
          <Icon name="clock" size={14} /> 等待可信工作台处理这次审批。
        </div>
      ) : null}
    </>
  );
}

function MotorCard(props: AnyProps) {
  const args = isRecordValue(props.args) ? props.args : {};
  const result = recordOf(props.result);
  const error = textOf(result.error) || (props.isError ? textOf(props.result) : '');
  const softWarn = isSoftSentWarning(result);
  const instruction = textOf(args.instruction) || textOf(result.instruction);
  const motorId = textOf(result.motor_id ?? result.request_id);
  return (
    <ToolShell
      props={props}
      result={result}
      error={error}
      steps={<LiveSashStepFeed name={props.toolName} toolCallId={props.toolCallId} result={result} pending={props.result === undefined && props.status?.type !== 'incomplete'} />}
      foot={motorId ? <span className="mono" title={motorId}>MOTOR {motorId.slice(0, 8)}</span> : undefined}
    >
      <div className="tool-detail no-thumb" style={{ gridColumn: '1 / -1' }}>
        <p>{instruction || '连续执行'}</p>
        {error ? <p className="sub" style={{ color: softWarn ? 'var(--amber)' : 'var(--red)' }}>{error}</p> : null}
      </div>
    </ToolShell>
  );
}

function HandoffCard(props: AnyProps) {
  const owner = useStudioState((state) => state.owner);
  const telemetry = useStudioState((state) => state.telemetry);
  const args = isRecordValue(props.args) ? props.args : {};
  const result = recordOf(props.result);
  const reason = textOf(args.reason) || textOf(result.reason) || 'Pi 请求玩家接管';
  const boss = /boss|首领|血条|警戒/i.test(reason);
  const error = textOf(result.error) || (props.isError ? textOf(props.result) : '');
  const released = Array.isArray(result.released) ? result.released.map(textOf).filter(Boolean) : [];
  const status = statusOf(props, result);
  return (
    <div className={`handoff-relay ${boss ? 'boss' : ''}`} style={{ marginTop: 0 }}>
      <div className="relay-chain">
        <span className="relay-node">Pi 规划器</span>
        <span className="muted">→</span>
        <span className="relay-node active">{owner === 'player' ? '玩家操作权' : owner === 'agent' ? '助手执行' : '玩家掌控'}</span>
        <span className="mono muted" style={{ marginLeft: 'auto' }}>{status.label}</span>
      </div>
      <div className="relay-meta">
        <span>原因：{reason}</span>
        <span>· 残留按键：{released.length ? released.join(', ') : telemetry.keys.length ? telemetry.keys.join(', ') : '0'}</span>
        <span>· 目标已保留</span>
        {error ? <span style={{ color: 'var(--red)' }}>· {error}</span> : null}
      </div>
    </div>
  );
}

function StopCard(props: AnyProps) {
  const args = isRecordValue(props.args) ? props.args : {};
  const result = recordOf(props.result);
  const error = textOf(result.error) || (props.isError ? textOf(props.result) : '');
  const reason = textOf(args.reason) || textOf(result.reason) || 'Pi 停止执行';
  const released = Array.isArray(result.released) ? result.released.map(textOf).filter(Boolean) : [];
  return (
    <ToolShell
      props={props}
      result={result}
      error={error}
      foot={<><span>停止与硬释放不等待 Pi</span>{released.length ? <span className="mono">松开 {released.join(', ')}</span> : null}</>}
    >
      <div className="tool-detail no-thumb" style={{ gridColumn: '1 / -1' }}>
        <p>{reason}</p>
        <p className="mono sub">{error || (result.granted === false ? '授权已撤销 · 键鼠已释放' : '已请求停止')}</p>
      </div>
    </ToolShell>
  );
}

function GenericCard(props: AnyProps) {
  const result = recordOf(props.result);
  const error = textOf(result.error) || (props.isError ? textOf(props.result) : '');
  const args = isRecordValue(props.args) ? props.args : {};
  const summary = textOf(args.instruction) || textOf(args.reason) || textOf(result.message) || textOf(result.reason) || (Object.keys(result).length ? JSON.stringify(result).slice(0, 140) : '调用中…');
  return (
    <CompactToolShell props={props} result={result} summaryText={summary} error={error}>
      <div className="tool-detail">
        <p>{summary}</p>
        <pre className="code-block">{JSON.stringify({ args, result }, null, 2)}</pre>
      </div>
    </CompactToolShell>
  );
}

const ObserveToolUI = makeAssistantToolUI({
  toolName: 'observe_game',
  display: 'standalone',
  render: (props: AnyProps) => <ObserveCard {...props} />,
});

const PerformActionToolUI = makeAssistantToolUI({
  toolName: 'perform_action',
  display: 'standalone',
  render: (props: AnyProps) => <PerformActionCard {...props} />,
});

const UiClickToolUI = makeAssistantToolUI({
  toolName: 'ui_click',
  display: 'standalone',
  render: (props: AnyProps) => <UiClickCard {...props} />,
});

const GoalCheckpointToolUI = makeAssistantToolUI({
  toolName: 'goal_checkpoint',
  display: 'standalone',
  render: (props: AnyProps) => <GoalCheckpointCard {...props} />,
});

const ExecuteToolUI = makeAssistantToolUI({
  toolName: 'execute_subgoal',
  display: 'standalone',
  render: (props: AnyProps) => <ExecuteCard {...props} />,
});

const MotorToolUI = makeAssistantToolUI({
  toolName: 'start_motor',
  display: 'standalone',
  render: (props: AnyProps) => <MotorCard {...props} />,
});

const StopToolUI = makeAssistantToolUI({
  toolName: 'stop_execution',
  display: 'standalone',
  render: (props: AnyProps) => <StopCard {...props} />,
});

const HandoffToolUI = makeAssistantToolUI({
  toolName: 'request_handoff',
  display: 'standalone',
  render: (props: AnyProps) => <HandoffCard {...props} />,
});

export function ToolUIs() {
  return (
    <>
      <ObserveToolUI />
      <PerformActionToolUI />
      <UiClickToolUI />
      <GoalCheckpointToolUI />
      <ExecuteToolUI />
      <MotorToolUI />
      <StopToolUI />
      <HandoffToolUI />
    </>
  );
}

export { GenericCard };
