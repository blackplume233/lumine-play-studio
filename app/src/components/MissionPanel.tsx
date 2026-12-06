import { useState } from 'react';
import { useAui, useAuiState } from '@assistant-ui/react';
import { useControlClient, useNotify, useStudioState } from '../lib/use-control';
import { isExternalCaller } from '../lib/normalize';
import type { LayoutMode, PresetRef, TimelineItem } from '../lib/types';
import { MissionStepper } from './MissionStepper';
import { LiveStream } from './LiveStream';
import { AgentThread } from './AgentThread';
import { Composer } from './Composer';

interface MissionPanelProps {
  layout: LayoutMode;
  draft: string;
  onDraft: (text: string) => void;
  onEvidence: (item: TimelineItem) => void;
}

interface SavedGoal {
  goal_id: string;
  text: string;
  status: string;
  preset: PresetRef;
  summary?: string;
  checkpoint?: { summary: string };
}

const GOAL_STATUSES: Record<string, string> = {
  active: '运行中', paused: '已暂停', handoff: '等待接管', interrupted: '已中断',
  completed: '已完成', failed: '失败', aborted: '已取消',
};
const RESUMABLE = { paused: true, handoff: true, interrupted: true };

export function MissionPanel({ layout, draft, onDraft, onEvidence }: MissionPanelProps) {
  const client = useControlClient();
  const notify = useNotify();
  const aui = useAui();
  const approval = useStudioState((state) => state.approval);
  const agent = useStudioState((state) => state.agent);
  const sessionId = useStudioState((state) => state.session_id);
  const preset = useStudioState((state) => state.preset);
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
  const [savedGoals, setSavedGoals] = useState<SavedGoal[] | null>(null);
  const [goalBusy, setGoalBusy] = useState(false);
  const running = localRunning || agent.status === 'running' || Boolean(approval);
  const canShowProgress = running || agent.status === 'error';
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

  const manageGoal = async (operation: 'list_goals' | 'pause_goal' | 'resume_goal', goalId?: string) => {
    setGoalBusy(true);
    try {
      if (operation === 'resume_goal') {
        await client.rpc(operation, { goal_id: goalId, session_id: sessionId }, { timeoutMs: 30_000 });
        setSavedGoals(null);
        return;
      }
      if (operation === 'pause_goal') await client.rpc(operation, { goal_id: goalId }, { timeoutMs: 30_000 });
      const goals = await client.rpc<SavedGoal[]>('list_goals', {});
      setSavedGoals(goals);
    } catch (error) {
      notify(error instanceof Error ? error.message : '目标操作失败', 'error');
    } finally { setGoalBusy(false); }
  };

  return (
    <section className="pane" aria-label="任务对话">
      {canShowProgress ? (
        <header className="mission-header">
          {running && agent.goal && !isExternalCaller(agent.caller)
            ? <div className="mission-goal" title={agent.goal}>{agent.goal}</div>
            : null}
          <MissionStepper />
        </header>
      ) : null}
      {layout === 'studio' ? (
        <div className="mission-header">
          {running && agent.goal_id
            ? <button type="button" className="btn btn-xs" disabled={goalBusy} onClick={() => void manageGoal('pause_goal', agent.goal_id)}>暂停目标</button>
            : <button type="button" className="btn btn-xs" disabled={goalBusy}
                onClick={() => savedGoals ? setSavedGoals(null) : void manageGoal('list_goals')}>{savedGoals ? '收起' : '已有目标'}</button>}
          {!running && savedGoals && (
            <div className="mission-goal-list">
              {savedGoals.length ? savedGoals.map((goal) => (
                <div key={goal.goal_id} className="mission-goal-entry">
                  <div className="mission-goal" title={goal.checkpoint?.summary ?? goal.summary}>{goal.text}</div>
                  <span>{GOAL_STATUSES[goal.status] ?? goal.status}</span>
                  {Object.hasOwn(RESUMABLE, goal.status) && <button type="button" className="btn btn-xs" disabled={goalBusy || !sessionId
                    || goal.preset?.extension_id !== preset?.extension_id || goal.preset?.profile_id !== preset?.profile_id}
                    onClick={() => void manageGoal('resume_goal', goal.goal_id)}>继续此目标</button>}
                </div>
              )) : <div className="mission-goal">暂无目标</div>}
            </div>
          )}
        </div>
      ) : null}
      {streamPreference ? <LiveStream onEvidence={onEvidence} /> : null}
      <AgentThread approval={approval} onEvidence={onEvidence} />
      <Composer
        draft={draft}
        onDraft={onDraft}
        running={running}
        stopping={stopping}
        onStop={() => void stopGoal()}
        streamOpen={streamPreference}
        onToggleStream={toggleStream}
      />
    </section>
  );
}
