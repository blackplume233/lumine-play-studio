import { useEffect, useState } from 'react';
import { useAui } from '@assistant-ui/react';
import { useControlClient, useNotify, useStudioState } from '../lib/use-control';
import type { LayoutMode, TimelineItem } from '../lib/types';
import { agentStatusLabel, autonomyLabel } from '../lib/normalize';
import { Icon } from '../lib/icons';
import { MissionStepper } from './MissionStepper';
import { LiveStream } from './LiveStream';
import { AgentThread } from './AgentThread';
import { Composer } from './Composer';

interface MissionPanelProps {
  layout: LayoutMode;
  draft: string;
  onDraft: (text: string) => void;
  onEvidence: (item: TimelineItem) => void;
  onFocusChange: (active: boolean) => void;
  onOpenLibrary: () => void;
}

export function MissionPanel({ layout, draft, onDraft, onEvidence, onFocusChange, onOpenLibrary }: MissionPanelProps) {
  const client = useControlClient();
  const notify = useNotify();
  const aui = useAui();
  const target = useStudioState((state) => state.target);
  const session = useStudioState((state) => state.session_id);
  const preset = useStudioState((state) => state.preset);
  const approval = useStudioState((state) => state.approval);
  const agent = useStudioState((state) => state.agent);
  const autonomy = useStudioState((state) => state.autonomy);
  const owner = useStudioState((state) => state.owner);
  const [streamOpen, setStreamOpen] = useState(true);
  const [stepperOpen, setStepperOpen] = useState(true);

  useEffect(() => {
    if (layout === 'overlay') setStreamOpen(true);
  }, [layout]);

  const running = agent.status === 'running' || owner === 'agent';
  const statusClass =
    agent.status === 'error'
      ? 'pill-tag red'
      : approval
        ? 'pill-tag amber'
        : running
          ? 'pill-tag blue'
          : agent.status === 'completed'
            ? 'pill-tag green'
            : 'pill-tag grey';
  const statusText = approval ? '等待审批' : agentStatusLabel(agent.status);

  const stopGoal = async () => {
    try {
      aui.thread.cancelRun();
      if (agent.run_id) await client.rpc('abort_goal', { run_id: agent.run_id }, { timeoutMs: 15_000 });
      notify('已请求中止当前 Pi 目标并释放执行。', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '中止 Pi 目标失败', 'error');
    }
  };

  return (
    <section className="pane" aria-label="Pi 任务协同面板">
      <header className="mission-header">
        <div className="mission-top">
          <div className="mission-id">
            <span className="pi-orb" aria-hidden="true">π</span>
            <div className="mission-text">
              <h2>{target ? (agent.goal || '等待目标') : '未绑定游戏窗口'}</h2>
              <div className="mission-meta">
                <span>Pi 规划器</span>
                <span className={statusClass}>{statusText}</span>
                {session ? <span className="mono">#{session.slice(0, 8)}</span> : null}
                {preset ? (
                  <span className="mono" title={`${preset.extension_id}/${preset.profile_id}`}>
                    {preset.extension_id}/{preset.profile_id}
                  </span>
                ) : target ? (
                  <span>未选择预设</span>
                ) : null}
              </div>
            </div>
          </div>
          <div className="mission-actions">
            {running ? (
              <button type="button" className="btn-xs danger" onClick={() => void stopGoal()} title="中止 Pi 目标并释放执行">
                <Icon name="stop" size={12} /> 中止
              </button>
            ) : null}
            {!session && target ? (
              <button type="button" className="btn-xs" onClick={onOpenLibrary} title="选择预设并附加窗口">
                附加
              </button>
            ) : null}
            <button
              type="button"
              className="btn-xs"
              aria-pressed={streamOpen}
              onClick={() => setStreamOpen((open) => !open)}
              title="展开或收起来自 Lumine 2 的实时输出流"
            >
              输出流
            </button>
            <button
              type="button"
              className="btn-xs"
              aria-expanded={stepperOpen}
              onClick={() => setStepperOpen((open) => !open)}
              title="显示或收起任务工作流步骤"
            >
              进度 {stepperOpen ? '▴' : '▾'}
            </button>
          </div>
        </div>
        {stepperOpen ? <MissionStepper /> : null}
        <div className="mission-meta" style={{ marginTop: 7 }}>
          <span>自主权：{autonomyLabel(autonomy)}</span>
          <span>· {owner === 'agent' ? '30Hz 执行' : '零键鼠发送'}</span>
          {approval ? <span>· 审批门禁待处理</span> : null}
        </div>
        {agent.error ? (
          <div className="notice error" role="alert" style={{ marginTop: 8 }}>
            <Icon name="alert" size={14} />
            <span>{agent.error}</span>
          </div>
        ) : null}
      </header>
      {streamOpen ? <LiveStream onEvidence={onEvidence} /> : null}
      <AgentThread approval={approval} />
      <Composer draft={draft} onDraft={onDraft} onFocusChange={onFocusChange} />
    </section>
  );
}
