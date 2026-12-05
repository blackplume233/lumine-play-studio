import { useState } from 'react';
import type { ReactNode } from 'react';
import { AssistantRuntimeProvider } from '@assistant-ui/react';
import { useAgUiRuntime } from '@assistant-ui/react-ag-ui';
import { LumineAgent } from '../lib/agui-agent';
import { useControlClient, useNotify } from '../lib/use-control';
import { ToolUIs } from './ToolUIs';

export function AgentRuntime({ children }: { children: ReactNode }) {
  const client = useControlClient();
  const notify = useNotify();
  const [agent] = useState(() => new LumineAgent(client, `studio-${crypto.randomUUID()}`));
  const runtime = useAgUiRuntime({
    agent,
    showThinking: true,
    onError: (error: Error) => notify(error.message || 'Pi 运行时错误', 'error'),
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ToolUIs />
      {children}
    </AssistantRuntimeProvider>
  );
}
