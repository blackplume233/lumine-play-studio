import { useState } from 'react';
import type { Autonomy } from './types';
import { useControlClient, useNotify, useStudioState } from './use-control';

export function useAutonomySwitch(): { change: (mode: Autonomy) => Promise<void>; changing: Autonomy | null } {
  const client = useControlClient();
  const notify = useNotify();
  const autonomy = useStudioState((state) => state.autonomy);
  const owner = useStudioState((state) => state.owner);
  const allowExternal = useStudioState((state) => state.allow_external ?? false);
  const [changing, setChanging] = useState<Autonomy | null>(null);

  const change = async (mode: Autonomy) => {
    if (changing) return;
    // Re-selecting delegate while the logical grant has been dropped is the
    // explicit way to hand the foreground back to the assistant.
    if (mode === autonomy && !(mode === 'delegate' && owner !== 'agent')) return;
    setChanging(mode);
    try {
      await client.rpc('set_autonomy', { mode, allow_external: allowExternal }, { timeoutMs: 45_000 });
    } catch (error) {
      notify(error instanceof Error ? error.message : '切换自主权失败', 'error');
    } finally {
      setChanging(null);
    }
  };

  return { change, changing };
}
