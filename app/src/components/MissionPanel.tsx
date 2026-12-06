import { useState } from 'react';
import { useAui, useAuiState } from '@assistant-ui/react';
import { useControlClient, useNotify, useStudioState } from '../lib/use-control';
import type { LayoutMode, TimelineItem } from '../lib/types';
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
}

export function MissionPanel({ layout, draft, onDraft, onEvidence, onFocusChange }: MissionPanelProps) {
  const client = useControlClient();
  const notify = useNotify();
  const aui = useAui();
  const approval = useStudioState((state) => state.approval);
  const agent = useStudioState((state) => state.agent);
  const localRunning = useAuiState((state) => state.thread.isRunning);
  const [streamPreference, setStreamPreference] = useState(() => {
    try {
      const saved = localStorage.getItem(`lumine.streamOpen.${layout}`);
      return saved === null ? layout === 'overlay' : saved === 'true';
    } catch {
      return layout === 'overlay';
    }
  });
  const [stopping, setStopping] = useState(false);
  const running = localRunning || agent.status === 'running' || Boolean(approval);
  const canShowProgress = running || agent.status === 'error';
  const showHeader = canShowProgress || Boolean(agent.error);
  const toggleStream = () => {
    const next = !streamPreference;
    setStreamPreference(next);
    try {
      localStorage.setItem(`lumine.streamOpen.${layout}`, String(next));
    } catch {
      /* Preference still applies to the current view. */
    }
  };

  const stopGoal = async () => {
    setStopping(true);
    try {
      if (agent.status === 'running' || approval) {
        await client.rpc('abort_goal', { run_id: agent.run_id ?? approval?.run_id }, { timeoutMs: 15_000 });
      } else {
        aui.thread.cancelRun();
      }
      notify('已中止目标', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : '中止 Pi 目标失败', 'error');
    } finally {
      setStopping(false);
    }
  };

  return (
    <section className="pane" aria-label="任务对话">
      {showHeader ? (
        <header className="mission-header">
          {running && agent.goal ? <div className="mission-goal" title={agent.goal}>{agent.goal}</div> : null}
          {canShowProgress ? <MissionStepper /> : null}
          {agent.error ? (
            <div className="notice error" role="alert" style={{ marginTop: canShowProgress ? 8 : 0 }}>
              <Icon name="alert" size={14} />
              <span>{agent.error}</span>
            </div>
          ) : null}
        </header>
      ) : null}
      {streamPreference ? <LiveStream onEvidence={onEvidence} /> : null}
      <AgentThread approval={approval} />
      <Composer
        draft={draft}
        onDraft={onDraft}
        onFocusChange={onFocusChange}
        running={running}
        stopping={stopping}
        onStop={() => void stopGoal()}
        streamOpen={streamPreference}
        onToggleStream={toggleStream}
      />
    </section>
  );
}
