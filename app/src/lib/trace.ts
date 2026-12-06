import { isExternalCaller, isRecordValue } from './normalize';
import type { AgentState, TimelineItem } from './types';

export function traceText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function sessionMatches(item: TimelineItem, sessionId: string): boolean {
  const source = item.raw.session_id ?? item.raw.submission_session_id;
  return typeof source === 'string' ? source === sessionId : item.raw.session_id !== null;
}

export function isSashStep(item: TimelineItem): boolean {
  return item.kind === 'decision' && (item.raw.phase === 'step' || (item.raw.source === 'motor_slice' && typeof item.raw.step === 'number'));
}

export function isSashTool(name: string): boolean {
  return name === 'execute_subgoal' || name === 'start_motor';
}

export function brainThinkingOf(item: TimelineItem): string {
  const { raw, kind } = item;
  return traceText(raw.thinking_summary) || traceText(raw.thinking)
    || (kind === 'thinking' || kind === 'thinking_delta' ? traceText(raw.text) || traceText(raw.delta) || item.summary : '');
}

export function modelThoughtsOf(record: Record<string, unknown>): string[] {
  const thought = traceText(record.thought).trim();
  if (thought) return [thought];
  const thoughts = Array.isArray(record.thoughts) ? record.thoughts : [record.thoughts];
  return thoughts.map((value) => traceText(value).trim()).filter(Boolean);
}

export function durationMsOf(record: Record<string, unknown>): number | undefined {
  const millis = record.duration_ms ?? record.elapsed_ms;
  if (typeof millis === 'number' && Number.isFinite(millis) && millis >= 0) return millis;
  const seconds = record.duration;
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  return undefined;
}

export interface FrameRef {
  id?: string | number;
  url?: string;
}

export function frameRef(record: Record<string, unknown>, side: 'before' | 'after' | 'frame' = 'frame'): FrameRef {
  const key = side === 'frame' ? side : `${side}_frame`;
  const id = record[`${key}_id`];
  const path = traceText(record[key]).replaceAll('\\', '/');
  return {
    id: typeof id === 'number' || (typeof id === 'string' && id) ? id : path.match(/(?:^|\/)(frames\/\d{8}\.jpg)$/)?.[1],
    url: traceText(record[`${key}_url`]) || undefined,
  };
}

export function preferFrame(first: FrameRef, second: FrameRef): FrameRef {
  if (first.id === undefined && !first.url) return second;
  return { id: first.id, url: first.url ?? (first.id === second.id ? second.url : undefined) };
}

export function archiveFrameUrl(frame: FrameRef, sessionId: string | null): string {
  if (frame.url) return frame.url;
  if (frame.id === undefined || !sessionId || !/^[a-f0-9]{32}$/i.test(sessionId)) return '';
  const id = String(frame.id);
  if (/^\d{1,8}$/.test(id)) return `/media/${sessionId}/frames/${id.padStart(8, '0')}.jpg`;
  return /^frames\/\d{8}\.jpg$/.test(id) ? `/media/${sessionId}/${id}` : '';
}

export function isIntermediateTurn(item: TimelineItem): boolean {
  return item.kind === 'assistant_turn' && (['toolUse', 'tool_use', 'tool_calls', 'intermediate'].includes(traceText(item.raw.status))
    || item.raw.intermediate === true);
}

export function sentReceiptCount(slices: readonly unknown[]): number {
  return slices.reduce<number>((sent, slice) => sent + Number(isRecordValue(slice) && (slice.sent ?? slice.input_sent) === true), 0);
}

interface StepContext {
  name: string;
  runId?: string;
  toolCallId?: string;
  requestId?: string;
  motorId?: string;
}

function stepAssociation(step: TimelineItem, context: StepContext): number {
  if (!isSashTool(context.name)) return 0;
  const stepRun = traceText(step.raw.run_id);
  if (stepRun && context.runId && stepRun !== context.runId) return 0;
  const motorId = traceText(step.raw.motor_id);
  if (motorId) {
    if (context.name !== 'start_motor') return 0;
    const expectedMotor = context.motorId || context.requestId;
    if (expectedMotor) return motorId === expectedMotor ? 3 : 0;
  } else if (step.request_id && context.requestId && step.request_id !== context.requestId) {
    return 0;
  }
  if (step.tool_call_id && context.toolCallId) return step.tool_call_id === context.toolCallId ? 2 : 0;
  return step.request_id && step.request_id === context.requestId ? 1 : 0;
}

export function stepsForTool(timeline: readonly TimelineItem[], sessionId: string | null, context: StepContext): TimelineItem[] {
  if (!sessionId) return [];
  return timeline.filter((item) => isSashStep(item) && sessionMatches(item, sessionId) && stepAssociation(item, context) > 0);
}

export function stoppedMotorIds(timeline: readonly TimelineItem[]): ReadonlySet<string> {
  const stopped = new Set<string>();
  for (const { kind, raw } of timeline) {
    if (kind === 'motor' && raw.state === 'stopped' && typeof raw.motor_id === 'string') stopped.add(raw.motor_id);
  }
  return stopped;
}

export interface TraceTool {
  kind: 'tool';
  item: TimelineItem;
  call?: TimelineItem;
  result?: TimelineItem;
  steps: TimelineItem[];
  motorRunning: boolean;
}

type TurnRecord = TraceTool | { kind: 'event'; item: TimelineItem };

export interface ExternalTurn {
  runId: string;
  caller: string;
  prompt: string;
  records: TurnRecord[];
  active: boolean;
  error?: string;
  failed: boolean;
  cancelled: boolean;
}

function stepContext(runId: string, tool: TraceTool): StepContext {
  return {
    name: traceText(tool.result?.raw.name) || traceText(tool.call?.raw.name),
    runId,
    toolCallId: tool.item.tool_call_id,
    requestId: tool.result?.request_id ?? tool.call?.request_id,
    motorId: traceText(tool.result?.raw.motor_id) || traceText(tool.call?.raw.motor_id),
  };
}

export function buildExternalTurns(timeline: readonly TimelineItem[], agent: AgentState, sessionId: string | null): ExternalTurn[] {
  if (!sessionId) return [];
  const rows = timeline.filter((item) => sessionMatches(item, sessionId)).sort((a, b) => a.elapsed - b.elapsed);
  const runs = new Map<string, { caller: string; prompt: string; rows: TimelineItem[] }>();
  const goals = new Map<string, TimelineItem>();
  for (const item of rows) {
    const runId = traceText(item.raw.run_id);
    if (item.kind === 'goal' && runId && !goals.has(runId)) goals.set(runId, item);
  }
  for (const item of rows) {
    const runId = traceText(item.raw.run_id);
    if (!runId) continue;
    let run = runs.get(runId);
    if (!run) {
      const goal = goals.get(runId);
      const current = agent.run_id === runId;
      const caller = goal?.caller ?? (current ? agent.caller : undefined) ?? item.caller;
      if (!isExternalCaller(caller) && goal?.raw.resumed !== true && !(current && agent.resumed)) continue;
      const prompt = goal?.summary || (current ? agent.goal : undefined) || '';
      if (!prompt) continue;
      run = { caller: caller ?? 'ui', prompt, rows: [] };
      runs.set(runId, run);
    }
    run.rows.push(item);
  }

  const turns = new Map<string, ExternalTurn>();
  const stoppedMotors = stoppedMotorIds(rows);
  const executionTools = new Map<string, { tool: TraceTool; context: StepContext }[]>();
  for (const [runId, run] of runs) {
    const current = runId === agent.run_id;
    const turn: ExternalTurn = {
      runId,
      caller: run.caller,
      prompt: run.prompt,
      active: current && agent.status === 'running',
      error: current && agent.status === 'error' ? agent.error : undefined,
      failed: current && agent.status === 'error',
      cancelled: current && agent.status === 'cancelled',
      records: [],
    };
    const tools = new Map<string, TraceTool>();
    for (const item of run.rows) {
      if (item === goals.get(runId)) continue;
      if (item.kind === 'assistant_turn') {
        turn.error = traceText(item.raw.error) || turn.error;
        turn.failed ||= item.raw.status === 'error' || Boolean(item.raw.error);
        turn.cancelled ||= item.raw.status === 'aborted' || item.raw.status === 'cancelled';
      }
      if (item.kind === 'tool' || item.kind === 'tool_result') {
        let tool = item.tool_call_id ? tools.get(item.tool_call_id) : undefined;
        if (!tool) {
          tool = { kind: 'tool', item, steps: [], motorRunning: false };
          turn.records.push(tool);
          if (item.tool_call_id) tools.set(item.tool_call_id, tool);
        }
        if (item.kind === 'tool' && !tool.call) {
          tool.call = item;
          continue;
        }
        if (item.kind === 'tool_result' && !tool.result) {
          tool.result = item;
          continue;
        }
      }
      if (!isSashStep(item)) turn.records.push({ kind: 'event', item });
    }
    for (const record of turn.records) {
      if (record.kind !== 'tool') continue;
      const context = stepContext(runId, record);
      if (!isSashTool(context.name)) continue;
      const motorId = context.name === 'start_motor' ? context.motorId || context.requestId : undefined;
      const result = record.result?.raw;
      record.motorRunning = Boolean(motorId && result && result.status !== 'error' && !result.error && !stoppedMotors.has(motorId));
      for (const id of new Set([context.toolCallId, context.requestId, context.motorId])) {
        if (!id) continue;
        const candidate = { tool: record, context };
        const list = executionTools.get(id);
        if (list) list.push(candidate);
        else executionTools.set(id, [candidate]);
      }
    }
    turns.set(runId, turn);
  }

  for (const step of rows) {
    if (!isSashStep(step)) continue;
    let matched: TraceTool | undefined;
    let best = 0;
    const candidates = new Map<TraceTool, StepContext>();
    for (const id of [step.tool_call_id, step.request_id, traceText(step.raw.motor_id)]) {
      if (!id) continue;
      for (const { tool, context } of executionTools.get(id) ?? []) candidates.set(tool, context);
    }
    for (const [tool, context] of candidates) {
      const score = stepAssociation(step, context);
      if (score > best) {
        best = score;
        matched = tool;
      } else if (score === best && best > 0) {
        matched = undefined;
      }
    }
    if (matched) matched.steps.push(step);
    else turns.get(traceText(step.raw.run_id))?.records.push({ kind: 'event', item: step });
  }
  for (const turn of turns.values()) turn.records.sort((a, b) => a.item.elapsed - b.item.elapsed);
  return [...turns.values()];
}
