import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import type { DockSide, LayoutMode, Owner } from './types';

export function isTauri(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

export async function invokeNative<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(command, args);
}

let pendingWindowMode = Promise.resolve();

export async function setWindowMode(mode: LayoutMode, side: DockSide, targetHwnd?: number): Promise<void> {
  if (!isTauri()) return;
  const request = pendingWindowMode.catch(() => undefined).then(() => invokeNative<void>('set_window_mode', {
    mode,
    side,
    ...(targetHwnd ? { targetHwnd } : {}),
  }));
  pendingWindowMode = request;
  await request;
}

let pendingFocus: Promise<void> | undefined;

export async function overlayFocus(active: boolean): Promise<void> {
  if (!isTauri()) return;
  if (!active) {
    await pendingFocus?.catch(() => undefined);
    await invokeNative('overlay_focus', { active });
    return;
  }
  if (pendingFocus) return pendingFocus;
  pendingFocus = invokeNative('overlay_focus', { active });
  try {
    await pendingFocus;
  } finally {
    pendingFocus = undefined;
  }
}

export async function listenOverlayFocus(onFocus: (active: boolean) => void): Promise<() => void> {
  return listen<{ active: boolean }>('lumine:overlay-focus', ({ payload }) => onFocus(payload.active));
}

export async function startWindowDrag(): Promise<void> {
  if (!isTauri()) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().startDragging();
}

export async function minimizeWindow(): Promise<void> {
  if (!isTauri()) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().minimize();
}

export async function isWindowMaximized(): Promise<boolean> {
  if (!isTauri()) return false;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  return getCurrentWindow().isMaximized();
}

export async function toggleMaximizeWindow(): Promise<boolean> {
  if (!isTauri()) return false;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const win = getCurrentWindow();
  const max = await win.isMaximized();
  if (max) {
    await win.unmaximize();
    return false;
  }
  await win.maximize();
  return true;
}

export async function closeWindow(): Promise<void> {
  if (!isTauri()) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().close();
}

export function ownerTone(owner: Owner): string {
  return owner === 'agent' ? 'var(--green)' : owner === 'boss' ? 'var(--red)' : owner === 'advise' ? 'var(--cyan)' : 'var(--amber)';
}
