/**
 * Thin stdio JSONL transport entrypoint delegating AgentBrain orchestration
 * to the cohesive `./brain/` module built on `@earendil-works/pi-coding-agent`.
 * See ../../THIRD_PARTY_NOTICES.md.
 */
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import {
  BrainService,
  controlToolFailure,
  latestContext,
  parseTacticalProposal,
  providerGameTools,
  pruneScreenshots,
  tacticalTools,
  toolErrorStatus,
  toolReceipt,
} from './brain/index.mjs';

export {
  controlToolFailure,
  latestContext,
  parseTacticalProposal,
  providerGameTools,
  pruneScreenshots,
  tacticalTools,
  toolErrorStatus,
  toolReceipt,
};

const output = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const brain = new BrainService({ emit: output });

async function handle(message) {
  try {
    const result = await brain.handle(message);
    if (result === null && (message.op === 'tool_response' || message.op === 'latest_state')) return;
    output({ type: 'result', id: message.id, result });
  } catch (error) {
    output({ type: 'result', id: message.id, error: String(error.message ?? error) });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => {
    try { void handle(JSON.parse(line)); }
    catch { output({ type: 'error', error: '无效 Pi 请求' }); }
  });
  lines.once('close', async () => {
    try {
      await brain.shutdown();
    } finally {
      // Provider connections can retain Node handles after the session is disposed.
      process.exit();
    }
  });
}
