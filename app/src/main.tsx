import { createRoot } from 'react-dom/client';
import './styles.css';
import { App } from './App';
import { ControlProvider } from './lib/use-control';
import { AgentRuntime } from './components/AgentRuntime';

const root = document.getElementById('root');
if (!root) throw new Error('缺少 #root 容器');

createRoot(root).render(
  <ControlProvider>
    <AgentRuntime>
      <App />
    </AgentRuntime>
  </ControlProvider>,
);
