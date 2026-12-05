import type { DockSide, LayoutMode, Owner } from './types';

export function isTauri(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

export async function invokeNative<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
}

export async function setWindowMode(mode: LayoutMode, side: DockSide, targetHwnd?: number): Promise<void> {
  if (!isTauri()) return;
  await invokeNative('set_window_mode', {
    mode,
    side,
    ...(targetHwnd ? { targetHwnd } : {}),
  });
}

export async function overlayFocus(active: boolean): Promise<void> {
  if (!isTauri()) return;
  await invokeNative('overlay_focus', { active });
}

export function ownerTone(owner: Owner): string {
  return owner === 'agent' ? 'var(--green)' : owner === 'boss' ? 'var(--red)' : owner === 'advise' ? 'var(--cyan)' : 'var(--amber)';
}
