import { useState } from 'react';
import type { Approval } from '../lib/types';
import { useControlClient, useNotify } from '../lib/use-control';
import { overlayFocus } from '../lib/native';
import { Icon } from '../lib/icons';

interface ApprovalGateProps {
  approval: Approval;
  compact?: boolean;
}

export function ApprovalGate({ approval, compact = false }: ApprovalGateProps) {
  const client = useControlClient();
  const notify = useNotify();
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null);
  const [resolved, setResolved] = useState<'approved' | 'declined' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const decide = async (approved: boolean) => {
    if (busy || resolved) return;
    setBusy(approved ? 'approve' : 'deny');
    setError(null);
    try {
      await client.rpc('resolve_approval', { id: approval.id, approved }, { timeoutMs: 45_000 });
      setResolved(approved ? 'approved' : 'declined');
      if (approved) {
        try {
          await overlayFocus(false);
        } catch {
          /* The native shell may not be in overlay mode; the approval itself stands. */
        }
        notify('审批通过：已授予这一次前台键鼠执行权。', 'success');
      } else {
        notify('已拒绝本次执行，保持零键鼠发送。', 'neutral');
      }
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : '审批提交失败';
      setError(message);
      notify(message, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      className="approval-card"
      data-resolved={resolved ?? 'pending'}
      aria-label="人机协同审批门禁"
      aria-busy={busy !== null}
    >
      <div className="approval-head">
        <span className="approval-title">
          <Icon name="shield" size={14} />
          审批门禁 · 申请键鼠执行权
        </span>
        <span className={`pill-tag ${resolved === 'approved' ? 'green' : resolved === 'declined' ? 'grey' : 'amber'}`}>
          {resolved === 'approved' ? '✓ 已授权' : resolved === 'declined' ? '已拒绝' : busy ? '提交中…' : '待确认'}
        </span>
      </div>
      {!compact ? (
        <p className="agent-text" style={{ fontSize: 12, color: 'var(--ink-2)' }}>
          进场后 Pi 将调用 <span className="mono">execute_subgoal</span> 交由 Lumine 2 执行下面这一项短时目标。授权仅限本次请求，执行完成或出现失焦、停止、<kbd className="kbd">Ctrl+F12</kbd> 时立即释放键鼠。
        </p>
      ) : null}
      <div className="scope-row">
        <span className="scope-tag">前台 SendInput (30 Hz)</span>
        <span className="scope-tag">单次上限 15s</span>
        <span className="scope-tag">失焦 / Ctrl+F12 释放</span>
      </div>
      <div className="notice info" style={{ fontSize: 12 }}>
        <Icon name="crosshair" size={14} />
        <span>{approval.instruction || 'Pi 请求执行当前短时目标'}</span>
      </div>
      {error ? <div className="notice error" role="alert">{error}</div> : null}
      {!resolved ? (
        <div className="btn-row">
          <button
            type="button"
            className="btn primary"
            disabled={busy !== null}
            onClick={() => void decide(true)}
            data-testid="approval-approve"
          >
            {busy === 'approve' ? '提交中…' : '已进场 · 授权执行'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy !== null}
            onClick={() => void decide(false)}
            data-testid="approval-deny"
          >
            {busy === 'deny' ? '提交中…' : '仅给建议'}
          </button>
        </div>
      ) : (
        <p className="muted" style={{ fontSize: 11.5 }}>
          {resolved === 'approved' ? '已放行本次执行，等待 Lumine 2 回报动作切片。' : '本次执行已取消，键鼠保持释放。'}
        </p>
      )}
    </section>
  );
}
