const path = require('node:path');
const { atomicJSON, PROVIDERS } = require('./core.cjs');
const CATEGORIES = ['general', 'code', 'debug', 'review', 'writing'];
const roleGroup = role => ['implementer', 'builder'].includes(role) ? 'builder' : ['reviewer'].includes(role) ? 'reviewer' : ['planner'].includes(role) ? 'planner' : 'analyst';
function rateAgent(store, runId, agentId, outcome) {
  if (!['accepted', 'rework', 'clear'].includes(outcome)) throw new Error('Choose accepted or needs work.');
  const run = store.runs(Infinity).find(r => r.id === runId);
  const agent = run?.agents.find(a => a.id === agentId);
  if (!run || run.demo || run.status === 'running' || !agent || agent.status !== 'completed' || !PROVIDERS.includes(agent.provider)) throw new Error('Only completed real agent outputs can be rated.');
  const ratings = store.read('ratings', {}), key = `${runId}:${agentId}`;
  if (outcome === 'clear') delete ratings[key];
  else ratings[key] = { runId, agentId, provider: agent.provider, role: roleGroup(agent.role), category: run.category || 'general', root: run.root, outcome, ratedAt: Date.now() };
  atomicJSON(path.join(store.dir, 'ratings.json'), ratings); return ratings;
}
function evidence(store, category, role, root) {
  const ratings = Object.values(store.read('ratings', {})).filter(r => r.category === category && r.role === roleGroup(role));
  const tally = list => Object.fromEntries(PROVIDERS.map(p => {
    const selected = list.filter(r => r.provider === p);
    return [p, { samples: selected.length, accepted: selected.filter(r => r.outcome === 'accepted').length }];
  }));
  const local = tally(ratings.filter(r => r.root === root));
  const enough = stats => PROVIDERS.every(p => stats[p].samples >= 2);
  const stats = enough(local) ? local : tally(ratings);
  return { stats, scope: enough(local) ? 'this project' : 'all projects', ready: enough(stats) };
}
function routingSettings(store, settings, category, role, root) {
  const e = evidence(store, category, role, root);
  if (settings.routingPolicy !== 'learned' || !e.ready || [0,100].includes(settings.codexWeight))
    return { settings, evidence: e, reason: settings.routingPolicy === 'learned' && !e.ready ? 'Balancing calls; learning needs two ratings per provider for this task type and role.' : 'Using your routing balance.' };
  const probability = p => (e.stats[p].accepted + 2) / (e.stats[p].samples + 4);
  const adjustment = Math.round(Math.max(-15, Math.min(15, (probability('codex') - probability('claude')) * 30)));
  const weight = Math.max(5, Math.min(95, settings.codexWeight + adjustment));
  return { settings: { ...settings, codexWeight: weight }, evidence: e,
    reason: `Ratings from ${e.scope} adjusted Codex's routing target from ${settings.codexWeight}% to ${weight}%. This is feedback, not a measured quality guarantee.` };
}
module.exports = { CATEGORIES, roleGroup, rateAgent, evidence, routingSettings };
