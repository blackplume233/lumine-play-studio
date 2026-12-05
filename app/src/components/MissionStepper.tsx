import { useStudioState } from '../lib/use-control';
import type { TimelineItem } from '../lib/types';

type StepStatus = 'done' | 'waiting' | 'active' | 'pending' | 'alert';

const STEPS = ['观察场景', '预设授权', '推进任务', 'Boss 守卫'] as const;

function hasObserved(timeline: TimelineItem[]): boolean {
  return timeline.some((item) => item.kind === 'tool' && item.raw.name === 'observe_game');
}

function hasExecuted(timeline: TimelineItem[]): boolean {
  return timeline.some((item) => item.kind === 'tool' && item.raw.name === 'execute_subgoal');
}

function hasBossHandoff(timeline: TimelineItem[]): boolean {
  return timeline.some((item) => item.kind === 'handoff' && /boss|首领|血条|警戒/i.test(item.summary));
}

export function MissionStepper() {
  const target = useStudioState((state) => state.target);
  const session = useStudioState((state) => state.session_id);
  const preset = useStudioState((state) => state.preset);
  const preview = useStudioState((state) => state.preview);
  const approval = useStudioState((state) => state.approval);
  const owner = useStudioState((state) => state.owner);
  const autonomy = useStudioState((state) => state.autonomy);
  const timeline = useStudioState((state) => state.timeline);
  const status = useStudioState((state) => state.agent.status);

  const observed = hasObserved(timeline) || Boolean(preview);
  const executed = hasExecuted(timeline);
  const boss = hasBossHandoff(timeline);
  const running = status === 'running' || owner === 'agent';

  let values: StepStatus[];
  if (!target) {
    values = ['active', 'pending', 'pending', 'pending'];
  } else if (!session) {
    values = [observed ? 'done' : 'active', preset ? 'waiting' : 'active', 'pending', 'pending'];
  } else {
    values = [
      observed ? 'done' : 'active',
      preset ? 'done' : 'waiting',
      approval ? 'waiting' : executed ? (running ? 'active' : 'done') : running ? 'active' : 'pending',
      owner === 'boss' ? 'alert' : boss ? 'done' : autonomy === 'delegate' || running ? 'waiting' : 'pending',
    ];
  }

  const labels = target
    ? STEPS
    : ['绑定窗口', '选择预设', '推进任务', 'Boss 守卫'] as const;

  return (
    <div className="stepper" aria-label="任务工作流步骤">
      {labels.map((label, index) => (
        <div key={label} className="step-node" data-status={values[index]}>
          <div className="step-bar" />
          <span className="step-label">{index + 1}. {label}</span>
        </div>
      ))}
    </div>
  );
}
