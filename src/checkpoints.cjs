const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { atomicJSON, clip } = require('./core.cjs');
function createCheckpoint(store, runId, agentId) {
  const run = store.runs(Infinity).find(r => r.id === runId);
  if (!run || run.demo || run.status === 'running') throw new Error('Finish or stop a real mission before creating a checkpoint.');
  const agent = (run.agents || []).find(a => a.id === agentId);
  if (!agent) throw new Error('Select an agent with useful progress.');
  const root = agent.root || run.root;
  const text = [
    'ORIGINAL OBJECTIVE\n' + clip(run.task, 6000),
    run.acceptance ? 'ACCEPTANCE CRITERIA\n' + clip(run.acceptance, 2000) : '',
    `SOURCE\n${agent.provider} / ${agent.title}; status: ${agent.status}. Workspace: ${root}`,
    'PROGRESS AND EVIDENCE\n' + clip(agent.text || run.result || 'No final output was returned. Inspect the workspace before repeating any actions.', 8000),
    run.error || agent.error ? 'BLOCKER\n' + clip(agent.error || run.error, 2000) : '',
    'NEXT STEP\nInspect current files, verify what is already complete, and continue only the remaining work. Prior findings may be stale. Do not assume a check passed unless there is evidence.',
  ].filter(Boolean).join('\n\n');
  const cp = { id: crypto.randomUUID(), parentRunId: run.id, sourceAgentId: agent.id, provider: agent.provider, root,
    category: run.category || 'general', createdAt: Date.now(), updatedAt: Date.now(), text, title: clip(run.task, 90) };
  atomicJSON(path.join(store.dir, 'checkpoints', cp.id + '.json'), cp); return cp;
}
function checkpoints(store) {
  const directory = path.join(store.dir, 'checkpoints');
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(f => f.endsWith('.json')).flatMap(f => { try { return [JSON.parse(fs.readFileSync(path.join(directory,f),'utf8'))]; } catch { return []; } }).sort((a,b) => b.updatedAt-a.updatedAt);
}
function getCheckpoint(store, id) {
  const cp = checkpoints(store).find(c => c.id === id);
  if (!cp) throw new Error('Checkpoint not found.'); return cp;
}
function saveCheckpoint(store, id, text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 24000) throw new Error('Checkpoint must contain 1–24,000 characters.');
  const cp = getCheckpoint(store, id); cp.text = text.trim(); cp.updatedAt = Date.now();
  atomicJSON(path.join(store.dir, 'checkpoints', cp.id + '.json'), cp); return cp;
}
module.exports = { createCheckpoint, checkpoints, getCheckpoint, saveCheckpoint };
