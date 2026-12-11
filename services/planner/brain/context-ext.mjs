import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { compactGameSession } from './compaction.mjs';

export const FRESH_FRAME_MS = 2000;

export function frameOf(context) {
  return context?.preview && typeof context.preview === 'object' ? context.preview : null;
}

export function currentPreview(context, sessionId) {
  if (!context || context.session_id !== sessionId) return null;
  const preview = frameOf(context);
  if (!preview) return null;
  if (Number.isFinite(preview.age_ms) && preview.age_ms > FRESH_FRAME_MS) return null;
  return preview;
}

function frameAt(frame) {
  return Number.isFinite(frame?.captured_at) ? frame.captured_at : null;
}

function newerFrame(incoming, current) {
  if (!current) return true;
  const incomingAt = frameAt(incoming);
  const currentAt = frameAt(current);
  if (incomingAt !== null && currentAt !== null) {
    return incomingAt > currentAt
      || (incomingAt === currentAt && (incoming.frame_id ?? -1) >= (current.frame_id ?? -1));
  }
  if (incomingAt !== null) return true;
  if (currentAt !== null) return false;
  return (incoming.frame_id ?? -1) >= (current.frame_id ?? -1);
}

export function latestContext(current, incoming) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return current;
  const currentEpoch = current?.runtime?.world_epoch;
  const incomingEpoch = incoming.runtime?.world_epoch;
  if (Number.isSafeInteger(currentEpoch) && (!Number.isSafeInteger(incomingEpoch) || incomingEpoch < currentEpoch)) return current;
  const currentSession = typeof current?.session_id === 'string' ? current.session_id : null;
  const incomingSession = typeof incoming?.session_id === 'string' ? incoming.session_id : null;
  if (currentSession && incomingSession && currentSession !== incomingSession) return current;
  const currentAt = Number.isFinite(current?.sampled_at) ? current.sampled_at : null;
  const incomingAt = Number.isFinite(incoming?.sampled_at) ? incoming.sampled_at : null;
  if (currentAt !== null && incomingAt !== null && incomingAt < currentAt) return current;
  if (incomingEpoch === currentEpoch) {
    const currentFrame = frameOf(current);
    const incomingFrame = frameOf(incoming);
    if (incoming.preview === null) return incoming;
    if (!incomingFrame) return currentFrame ? current : incoming;
    if (!Number.isSafeInteger(incomingFrame.frame_id)) return current;
    if (incomingFrame.session_id && currentSession && incomingFrame.session_id !== currentSession) return current;
    if (!currentFrame) {
      // A frame after a loss is a recovery only if it is newer than the last
      // frame we saw. A lower frame_id is valid when the capture restarted.
      const lastAt = Number.isFinite(current?.capture?.last_frame?.captured_at)
        ? current.capture.last_frame.captured_at : null;
      const incomingFrameAt = frameAt(incomingFrame);
      if (lastAt !== null && incomingFrameAt !== null && incomingFrameAt <= lastAt) return current;
      return incoming;
    }
    if (!newerFrame(incomingFrame, currentFrame)) return current;
  }
  return incoming;
}

export function contextWithoutImage(context) {
  const preview = frameOf(context);
  if (!preview || !Object.hasOwn(preview, 'image')) return context;
  const { image, ...metadata } = preview;
  return { ...context, preview: metadata };
}

export async function observationImage(sessionId, observation) {
  if (Number.isFinite(observation?.age_ms) && observation.age_ms > FRESH_FRAME_MS) return undefined;
  if (typeof observation?.image === 'string' && observation.image) return observation.image;
  const data = process.env.LUMINE_STUDIO_DATA;
  if (!data || !/^[a-fA-F0-9]{32}$/.test(sessionId) || typeof observation?.file !== 'string') return undefined;
  const directory = resolve(data, 'sessions', sessionId);
  const file = isAbsolute(observation.file) ? observation.file : join(directory, observation.file);
  if (!/^frames[\\/]\d{8}\.jpg$/.test(relative(directory, file))) return undefined;
  try { return await readFile(file, 'base64'); } catch { return undefined; }
}

/**
 * Keep at most `limit` newest images across message history and strip older images.
 */
export function pruneScreenshots(messages, limit = 2) {
  let remaining = limit;
  let outbound = messages;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if ((message.role !== 'user' && message.role !== 'toolResult') || !Array.isArray(message.content)) continue;
    let firstKeptImage = message.content.length;
    let dropped = false;
    for (let part = message.content.length - 1; part >= 0; part--) {
      if (message.content[part].type !== 'image') continue;
      if (remaining === 0) dropped = true;
      else {
        remaining--;
        firstKeptImage = part;
      }
    }
    if (dropped) {
      if (outbound === messages) outbound = messages.slice();
      const content = message.content.filter((part, position) => part.type !== 'image' || position >= firstKeptImage);
      outbound[index] = { ...message, content: content.length ? content : [{ type: 'text', text: '已省略历史游戏画面' }] };
    }
  }
  return outbound;
}

/**
 * Trusted inline Pi extension managing:
 * 1) dynamic system prompt refresh (`before_agent_start`),
 * 2) screenshot history pruning + Blackboard & live state injection (`context`),
 * 3) game-aware compaction (`session_before_compact`).
 */
export function createBrainExtension({ getState, completeFn } = {}) {
  return (pi) => {
    pi.on('before_agent_start', () => {
      const state = getState?.();
      if (!state?.systemPrompt) return undefined;
      const memoryHighlights = state.memory?.formatPromptHighlights?.() ?? '';
      return {
        systemPrompt: memoryHighlights
          ? `${state.systemPrompt}\n\n${memoryHighlights}`
          : state.systemPrompt,
      };
    });

    pi.on('context', async (event) => {
      const state = getState?.();
      if (!state) return undefined;
      const messages = Array.isArray(event.messages) ? event.messages : [];
      const acceptsImages = Boolean(state.acceptsImages);
      const inspectImage = acceptsImages ? state.pendingInspect : undefined;
      state.pendingInspect = undefined;
      const imageLimit = inspectImage ? 1 : (acceptsImages ? (state.imageBudget ?? 0) : 0);
      const pruned = pruneScreenshots(messages, inspectImage ? 0 : imageLimit);

      const snapshot = state.context;
      const blackboard = state.blackboard;
      const boardText = blackboard?.formatPromptSummary?.();
      const blocks = [];
      if (boardText) blocks.push({ type: 'text', text: boardText });

      if (snapshot) {
        const preview = currentPreview(snapshot, state.session_id);
        const age = Number.isFinite(preview?.age_ms) ? `${Math.round(preview.age_ms)} ms` : '未知';
        const detail = snapshot.capture?.last_error ? `（${String(snapshot.capture.last_error).slice(0, 200)}）` : '';
        const label = preview ? `当前画面可用，帧龄 ${age}` : `当前无可用画面${detail}`;
        blocks.push({ type: 'text', text: `最新游戏状态（仅供参考，${label}）：${JSON.stringify(contextWithoutImage(snapshot))}` });
        if (acceptsImages && state.attachLiveImage === true && preview) {
          const image = await observationImage(state.session_id, preview);
          if (image) blocks.push({ type: 'image', data: image, mimeType: 'image/jpeg' });
        }
      }
      if (inspectImage) blocks.push({ type: 'image', data: inspectImage, mimeType: 'image/jpeg' });

      if (!blocks.length) return { messages: pruned };
      const contextMessage = { role: 'user', timestamp: Date.now(), content: blocks };
      const last = pruned.at(-1);
      const merged = last?.role === 'user'
        ? [...pruned.slice(0, -1), contextMessage, last]
        : [...pruned, contextMessage];
      return { messages: pruneScreenshots(merged, imageLimit) };
    });

    pi.on('session_before_compact', async (event, ctx) => {
      const state = getState?.();
      if (!event?.preparation || !ctx?.model) return undefined;
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
      if (!auth?.ok || !auth.apiKey) return undefined;
      const compaction = await compactGameSession({
        preparation: event.preparation,
        model: ctx.model,
        apiKey: auth.apiKey,
        headers: auth.headers,
        thinkingLevel: state?.thinkingLevel,
        signal: event.signal,
        blackboard: state?.blackboard,
        completeFn,
      });
      return { compaction };
    });
  };
}
