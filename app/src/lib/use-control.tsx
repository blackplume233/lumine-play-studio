import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type { StudioState, ToastMessage } from './types';
import { ControlClient, type ActivityEntry, type ControlSnapshot } from './control';

const ControlContext = createContext<ControlClient | null>(null);

export function ControlProvider({ children }: { children: ReactNode }) {
  const [client] = useState(() => new ControlClient());
  useEffect(() => {
    void client.start().catch(() => undefined);
    return () => client.dispose();
  }, [client]);
  return <ControlContext.Provider value={client}>{children}</ControlContext.Provider>;
}

export function useControlClient(): ControlClient {
  const client = useContext(ControlContext);
  if (!client) throw new Error('ControlProvider 未挂载');
  return client;
}

type Equality<T> = (left: T, right: T) => boolean;

function useSnapshot<T>(selector: (snapshot: ControlSnapshot) => T, equals: Equality<T> = Object.is): T {
  const client = useControlClient();
  const cache = useRef<{ snapshot: ControlSnapshot; value: T } | null>(null);
  const read = (): T => {
    const snapshot = client.getSnapshot();
    const current = cache.current;
    if (current && current.snapshot === snapshot) return current.value;
    const value = selector(snapshot);
    if (current && equals(current.value, value)) {
      cache.current = { snapshot, value: current.value };
      return current.value;
    }
    cache.current = { snapshot, value };
    return value;
  };
  return useSyncExternalStore(client.subscribe, read, read);
}

export function useStudioState<T>(selector: (state: StudioState) => T, equals?: Equality<T>): T {
  return useSnapshot((snapshot) => selector(snapshot.state), equals);
}

export function useRunTrace(): ControlSnapshot['runTrace'] {
  return useSnapshot((snapshot) => snapshot.runTrace);
}

export function useConnection(): ControlSnapshot['connection'] {
  return useSnapshot((snapshot) => snapshot.connection);
}

export function useControlError(): string | null {
  return useSnapshot((snapshot) => snapshot.error);
}

export function useControlConfig(): ControlSnapshot['config'] {
  return useSnapshot((snapshot) => snapshot.config);
}

export function useToasts(): readonly ToastMessage[] {
  return useSnapshot((snapshot) => snapshot.toasts);
}

export function useActivity(): readonly ActivityEntry[] {
  return useSnapshot((snapshot) => snapshot.activity);
}

export function useMediaUrl(): (raw: string | null | undefined, cacheKey?: number | string) => string {
  const client = useControlClient();
  return useCallback(
    (raw: string | null | undefined, cacheKey?: number | string) => client.mediaUrl(raw, cacheKey),
    [client],
  );
}

export function useNotify(): (text: string, tone?: ToastMessage['tone']) => void {
  const client = useControlClient();
  return useCallback(
    (text: string, tone: ToastMessage['tone'] = 'neutral') => client.notify(text, tone),
    [client],
  );
}
