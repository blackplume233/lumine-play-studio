// Prompt structure adapted from LumineResearch/Lumine2 client/prompts (149cc3e, Apache-2.0).
// https://github.com/LumineResearch/Lumine2/tree/149cc3e/client/prompts
import { readFileSync } from 'node:fs';

const template = (file) => readFileSync(new URL(file, import.meta.url), 'utf8').trim();
const languages = {
  zh: {
    base: template('./default_prompt.txt'), adaptive: template('./prompts/reasoning.txt'), instant: template('./prompts/instant.txt'),
    game: '当前进行的游戏', preset: '预设', controls: '当前游戏的基础按键介绍', shortcuts: '快捷键',
    tips: '当前游戏的操作提示', safety: '安全边界', context: '交互约定', unnamed: '当前游戏',
    unlock: (key, mode) => mode === 'hold' ? `按住 ${key} 显示鼠标。` : `按 ${key} 切换鼠标显示。`,
    bindings: { dialogue_advance_keys: '对白继续', choice_keys: '选择', confirm_keys: '确认', cancel_keys: '返回' },
    forbidden: '禁止操作',
  },
  en: {
    base: template('./default_prompt.en.txt'), adaptive: template('./prompts/reasoning.en.txt'), instant: template('./prompts/instant.en.txt'),
    game: 'Current game', preset: 'Profile', controls: 'Game controls', shortcuts: 'Shortcuts',
    tips: 'Gameplay tips', safety: 'Safety rules', context: 'Interaction bindings', unnamed: 'Current game',
    unlock: (key, mode) => mode === 'hold' ? `Hold ${key} to show the cursor.` : `Press ${key} to toggle the cursor.`,
    bindings: { dialogue_advance_keys: 'Advance dialogue', choice_keys: 'Choose', confirm_keys: 'Confirm', cancel_keys: 'Back' },
    forbidden: 'Forbidden intents',
  },
};

function section(title, lines) {
  return lines.length ? `**${title}**\n${lines.join('\n')}` : '';
}

function gameSection(profile, extension, labels) {
  const info = profile.lumine_profile ?? {};
  const game = info.game_name ?? extension.label ?? profile.label ?? labels.unnamed;
  const profileLabel = profile.label && profile.label !== game ? `${labels.preset}: ${profile.label}` : '';
  const controls = (info.control_groups ?? []).map(({ label, controls }) => `${label}\n${controls.map((value) => `- ${value}`).join('\n')}`);
  if (profile.controls) controls.unshift(profile.controls);
  const shortcuts = profile.playbook?.shortcuts.map(({ action, keys }) => `- ${action}: ${keys.join(' / ')}`) ?? [];
  const { cursor_unlock, semantic_bindings, safety_fences } = profile.game_context ?? {};
  const context = [];
  if (cursor_unlock?.key) context.push(labels.unlock(cursor_unlock.key, cursor_unlock.mode));
  for (const [field, label] of Object.entries(labels.bindings)) {
    const keys = semantic_bindings?.[field];
    if (keys?.length) context.push(`${label}: ${keys.join(' / ')}`);
  }
  const safety = (info.safety_rules ?? []).map((rule) => `- ${rule}`);
  const forbidden = safety_fences?.forbidden_intents;
  if (forbidden?.length) safety.push(`${labels.forbidden}: ${forbidden.join(', ')}`);
  return [section(labels.game, [game, profileLabel].filter(Boolean)), section(labels.controls, controls),
    section(labels.shortcuts, shortcuts), section(labels.context, context),
    section(labels.tips, [profile.lumine_prompt, ...(info.gameplay_tips ?? []).map((tip) => `- ${tip}`)].filter(Boolean)),
    section(labels.safety, safety)].filter(Boolean).join('\n\n');
}

export function compileLuminePrompt({ profile = {}, extension = {}, instruction, mode = 'adaptive', historyRounds = 15 }) {
  const labels = profile.lumine_profile?.language === 'en' ? languages.en : languages.zh;
  const ending = (mode === 'instant' ? labels.instant : labels.adaptive)
    .replace('<history_rounds>', () => String(historyRounds))
    .replace('<instruction>', () => instruction);
  return [labels.base, gameSection(profile, extension, labels), ending].join('\n\n');
}
