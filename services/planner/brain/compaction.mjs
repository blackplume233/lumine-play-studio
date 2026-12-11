import { convertToLlm, serializeConversation } from '@earendil-works/pi-coding-agent';

export const GAME_COMPACTION_SYSTEM_PROMPT = `你是 Lumine Play Studio 游戏大脑的上下文压缩助手。
你的任务是读取玩家与游戏大脑的对话、工具调用回执和当前世界状态黑板，生成一份结构化的游戏进度检查点摘要，让后续推理能无缝续玩。

严禁继续对话，严禁回答对话中的问题，只输出结构化摘要。`;

export function buildGameCompactionPrompt({ conversationText, previousSummary, blackboardSummary }) {
  const sections = [];
  if (conversationText) {
    sections.push(`<conversation>\n${conversationText}\n</conversation>`);
  }
  if (previousSummary) {
    sections.push(`<previous-summary>\n${previousSummary}\n</previous-summary>`);
  }
  if (blackboardSummary) {
    sections.push(`<blackboard>\n${blackboardSummary}\n</blackboard>`);
  }
  sections.push(`请严格按以下结构输出中文压缩摘要（如存在 <previous-summary> 请合并更新，保留仍有效的历史事实）：

## 玩家目标 (Goal)
- [用户的原始目标及当前核心阶段目标]

## 当前游戏状态 (World State)
- 位置/场景：[当前房间、地图或界面]
- 道具/资源：[背包道具、数值或关键状态]
- 已解开/已发现：[已解锁机关、重要线索、NPC 信息]

## 已完成进度 (Progress)
### Done
- [x] [已经过画面或回执验证完成的子目标]

### In Progress
- [ ] [正在推进的子目标与当前小脑队列状态]

### Blocked / Failed Attempts
- [当前卡点、前置条件失败或已验证无效的尝试，避免重复踩坑]

## 下一步计划 (Next Steps)
1. [接下来应先核对的画面/状态与具体动作]

保持简洁准确，优先保留黑板中的确定事实、world_epoch、frame_id 与已验证线索；不要保留编码文件路径占位。`);
  return sections.join('\n\n');
}

export function fallbackGameSummary({ blackboard, previousSummary } = {}) {
  const board = blackboard?.snapshot?.() ?? blackboard;
  const ws = board?.world_state ?? {};
  const facts = board?.facts ?? {};
  const lines = [
    '## 玩家目标 (Goal)',
    `- ${facts.active_goal ?? '以最新用户对话目标为准'}`,
    '',
    '## 当前游戏状态 (World State)',
    `- 位置/场景：${ws.location ?? '未知（请结合最新观察确认）'}`,
    `- 阶段：${ws.phase ?? '进行中'}（world_epoch=${facts.world_epoch ?? '未知'}, mode=${facts.interaction_mode ?? 'unknown'}）`,
    `- 道具/资源：${ws.inventory?.length ? ws.inventory.join('、') : '暂无记录'}`,
    `- 已发现线索：${ws.discovered_clues?.length ? ws.discovered_clues.join('；') : '暂无'}`,
    `- 已解锁：${ws.unlocked?.length ? ws.unlocked.join('；') : '暂无'}`,
    '',
    '## 已完成进度 (Progress)',
    '### Blocked / Failed Attempts',
    `- 阻塞：${ws.blockers?.length ? ws.blockers.join('；') : '无'}`,
    `- 失败尝试：${ws.failed_attempts?.length ? ws.failed_attempts.join('；') : '无'}`,
  ];
  if (previousSummary) {
    lines.push('', '## 上一检查点延续', previousSummary.slice(0, 2000));
  }
  return lines.join('\n');
}

/**
 * Summarize history into a game-state checkpoint preserving goals, world state, and blackboard facts.
 */
export async function compactGameSession({
  preparation,
  model,
  apiKey,
  headers,
  thinkingLevel,
  signal,
  blackboard,
  completeFn,
}) {
  const { messagesToSummarize = [], turnPrefixMessages = [], firstKeptEntryId, tokensBefore = 0, previousSummary, settings } =
    preparation ?? {};
  const reserveTokens = settings?.reserveTokens ?? 16384;
  const maxTokens = Math.max(512, Math.floor(0.8 * reserveTokens));
  const combined = [...messagesToSummarize, ...turnPrefixMessages];
  const llmMessages = combined.length ? convertToLlm(combined) : [];
  const conversationText = llmMessages.length ? serializeConversation(llmMessages) : '';
  const blackboardSummary = blackboard?.formatPromptSummary?.() ?? '';
  const promptText = buildGameCompactionPrompt({ conversationText, previousSummary, blackboardSummary });

  const complete = completeFn ?? (await import('@earendil-works/pi-ai')).completeSimple;
  const completionOptions = model?.reasoning && thinkingLevel && thinkingLevel !== 'off'
    ? { maxTokens, signal, apiKey, headers, reasoning: thinkingLevel }
    : { maxTokens, signal, apiKey, headers };

  let summary;
  try {
    const response = await complete(
      model,
      {
        systemPrompt: GAME_COMPACTION_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: [{ type: 'text', text: promptText }], timestamp: Date.now() }],
      },
      completionOptions,
    );
    if (response?.stopReason === 'error') {
      throw new Error(response.errorMessage || '游戏摘要生成失败');
    }
    const text = Array.isArray(response?.content)
      ? response.content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n').trim()
      : '';
    summary = text || fallbackGameSummary({ blackboard, previousSummary });
  } catch (error) {
    if (signal?.aborted) throw error;
    summary = fallbackGameSummary({ blackboard, previousSummary });
  }

  return {
    summary,
    firstKeptEntryId,
    tokensBefore,
    details: {
      kind: 'game_compaction',
      blackboardVersion: blackboard?.snapshot?.()?.version ?? 0,
    },
  };
}
