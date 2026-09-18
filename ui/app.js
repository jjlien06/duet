const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const state = { root: '', files: [], mode: 'solo', settings: {}, stats: {}, limits: {}, connections: {}, runs: [], current: null, active: false, view: 'mission' };
const emptyOutput = $('#result').innerHTML;
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => Number(n || 0).toLocaleString();
const compact = n => n >= 1000000 ? (n / 1000000).toFixed(1) + 'm' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : fmt(n);
let toastTimer;
function toast(text, error = false) { $('#toast').textContent = text; $('#toast').className = 'toast' + (error ? ' error' : ''); clearTimeout(toastTimer); toastTimer = setTimeout(() => $('#toast').classList.add('hidden'), error ? 9000 : 4500); }
async function api(method, ...args) {
  const result = await window.duet[method](...args);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
function guard(fn) { return async (...args) => { try { await fn(...args); } catch (e) { toast(e.message, true); } }; }
function switchView(name) {
  state.view = name;
  $$('.view').forEach(v => v.classList.toggle('hidden', v.id !== 'view-' + name));
  $$('.nav').forEach(n => n.classList.toggle('active', n.dataset.view === name));
  if (name === 'usage') renderUsage();
  if (name === 'history') renderHistory();
}
function request(demo = false) {
  return { root: state.root, files: state.files, task: demo ? 'Explore the Duet agent workflow' : $('#task').value,
    acceptance: $('#acceptance').value, mode: demo ? 'team' : state.mode, provider: $('#provider').value, write: !demo && $('#write').checked, demo,
    category: $('#category')?.value || 'general', checkpointId: demo ? null : state.checkpointId || null };
}
function updateControls() {
  const max = ['team', 'builders'].includes(state.mode) ? (state.settings.maxWorkers || 2) + 2 : state.mode === 'review' ? 2 : 1;
  $('#call-budget').innerHTML = `${max}<small>${state.mode === 'team' ? 'maximum planned calls' : 'planned agent call' + (max > 1 ? 's' : '')}</small>`;
  if (state.current) $('#call-budget').innerHTML = `${state.current.agents.length}<small>${state.current.demo ? 'agents in simulation' : 'calls in selected mission'}</small>`;
  $('#run-hint').textContent = `${$('#write').checked ? 'File edits enabled' : 'Read-only'} · ${max} planned call${max > 1 ? 's' : ''}`;
  $('#workspace-text').textContent = state.root ? state.root.replace(/^\/Users\/[^/]+/, '~') : 'Choose a project folder';
  $('#workspace').title = state.root;
  $('#run').classList.toggle('hidden', state.active);
  $('#cancel').classList.toggle('hidden', !state.active);
  for (const id of ['workspace', 'task', 'acceptance', 'attach', 'clear-files', 'provider', 'write', 'demo']) $('#' + id).disabled = state.active;
  $$('.mode').forEach(b => b.disabled = state.active);
  $('#file-count').textContent = state.files.length ? `· ${state.files.length} attached` : '';
  $('#attachments').textContent = state.files.join(', ');
  $('#attachments').title = state.files.join('\n');
  $('#export').disabled = !state.current;
  $('#header-status').textContent = state.active ? 'Mission in progress' : 'Ready when you are';
  if (typeof renderFeatures === 'function') renderFeatures();
}
function renderConnections() {
  $('#connections').innerHTML = ['codex', 'claude'].map(p => {
    const c = state.connections[p], paused = state.limits[p]?.until > Date.now();
    const label = paused ? 'Paused' : c?.ready ? 'Connected' : 'Not connected';
    const badge = $('#' + p + '-badge'); badge.textContent = label; badge.className = 'badge' + (c?.ready && !paused ? '' : ' off');
    return `<div class="connection" title="${esc(c?.detail || 'Checking connection')} · ${label}"><span class="${p === 'codex' ? 'teal' : 'orange'}">${p === 'codex' ? 'C' : '✳'}</span>${p === 'codex' ? 'Codex' : 'Claude Code'}<span class="status-dot ${c?.ready && !paused ? '' : 'off'}"></span></div>`;
  }).join('');
}
function renderMetrics() {
  for (const p of ['codex', 'claude']) {
    const s = state.stats[p] || {};
    $('#' + p + '-total').innerHTML = `${compact((s.input || 0) + (s.output || 0))}<small>tokens observed</small>`;
    $('#' + p + '-calls').textContent = `${fmt(s.calls)} call${s.calls === 1 ? '' : 's'} in Duet`;
  }
}
function graphNodes() {
  const run = state.current;
  const mode = run?.mode || state.mode;
  const agents = run?.agents || [];
  const node = (id, title, role, x, y, provider = 'auto') => {
    const a = [...agents].reverse().find(a => a.id === id || a.id.startsWith(id + '-fallback'));
    return { id, title, role, x, y, provider, status: run ? 'waiting' : 'preview', ...a };
  };
  if (['team', 'builders'].includes(mode)) {
    const builders = mode === 'builders';
    const research = agents.filter(a => a.role === (builders ? 'builder' : 'researcher') && !a.id.endsWith('-fallback'));
    const plannedCount = run?.events?.find(e => e.type === 'plan.ready')?.tasks?.length;
    const count = plannedCount || (run?.demo ? 2 : run?.settings?.maxWorkers || state.settings.maxWorkers || 2);
    const nodes = [node('brief', 'Your brief', 'input', 8,50), node('planner','Scope the task','planner',27,50),
      ...Array.from({ length: count }, (_, i) => node((builders ? 'builder-' : 'research-') + (i+1), research[i]?.title || (builders ? 'Isolated builder ' : 'Focused research ') + (i+1), builders ? 'builder' : 'researcher',49,count === 1 ? 50 : i ? 76 : 24)),
      node('implementer',builders ? 'Review combined branch' : run?.write ? 'Build the solution' : 'Combine findings','analyst',73,50), node('outcome',builders ? 'Review & apply' : 'The outcome','output',92,50)];
    const edges = [['brief','planner'], ...nodes.filter(n => ['researcher','builder'].includes(n.role)).flatMap(n => [['planner',n.id],[n.id,'implementer']]), ['implementer','outcome']];
    return { nodes, edges };
  }
  if (mode === 'review') return { nodes: [node('brief','Your brief','input',10,50),node('implementer','Work the task','analyst',36,50),node('reviewer','Second opinion','reviewer',64,50),node('outcome','The outcome','output',90,50)], edges:[['brief','implementer'],['implementer','reviewer'],['reviewer','outcome']] };
  return { nodes: [node('brief','Your brief','input',18,50),node('implementer','One focused agent','analyst',50,50),node('outcome','The outcome','output',82,50)], edges:[['brief','implementer'],['implementer','outcome']] };
}
function renderGraph() {
  const { nodes, edges } = graphNodes(), run = state.current;
  const paths = edges.map(([from,to]) => {
    const a = nodes.find(n => n.id === from), b = nodes.find(n => n.id === to);
    const x1 = a.x*10, x2 = b.x*10, y1 = a.y*2.28, y2 = b.y*2.28;
    return `<path class="edge ${state.active && b.status === 'running' ? 'flow' : ''}" d="M${x1},${y1} C${(x1+x2)/2},${y1} ${(x1+x2)/2},${y2} ${x2},${y2}"/>`;
  }).join('');
  $('#graph').innerHTML = `<svg viewBox="0 0 1000 228" preserveAspectRatio="none" aria-hidden="true">${paths}</svg>` + nodes.map(n => {
    const system = ['input','output'].includes(n.role), provider = n.provider === 'auto' ? 'Auto route' : n.provider === 'codex' ? 'Codex' : 'Claude';
    const caption = system ? n.role === 'input' ? 'Intent + context' : run?.status === 'completed' ? 'Ready to inspect' : 'Evidence + next steps' : n.status === 'preview' ? 'Starts when needed' : n.status === 'completed' ? n.usage?.reported ? `${compact(n.usage.input+n.usage.output)} reported tokens` : 'Complete' : n.status;
    return `<button class="graph-node ${n.provider} ${n.status} ${n.role === 'input' ? 'input-node' : n.role === 'output' ? 'output-node' : ''}" style="left:${n.x}%;top:${n.y}%" data-node="${esc(n.id)}" aria-label="Inspect ${esc(n.title)}"><div class="node-top"><span class="node-icon">${system ? n.role === 'input' ? '▱' : '↗' : n.provider === 'claude' ? '✳' : n.provider === 'codex' ? 'C' : '◇'}</span><span>${system ? n.role === 'input' ? 'You' : 'Result' : provider}</span><span class="node-status">${n.status === 'completed' ? '✓' : n.status === 'running' ? '◌' : n.status === 'failed' ? '!' : '·'}</span></div><div class="node-title">${esc(n.title)}</div><div class="node-caption">${esc(caption)}</div></button>`;
  }).join('');
  $$('.graph-node').forEach(b => b.onclick = () => inspectNode(b.dataset.node));
  $('#graph-tag').textContent = run ? run.demo ? 'SIMULATION · NO USAGE' : run.status.replaceAll('_',' ').toUpperCase() : 'WORKFLOW PREVIEW';
  $('#graph-caption').textContent = run?.demo ? 'Simulated agents. No model calls or file edits.' : (run?.mode || state.mode) === 'solo' ? 'One focused agent. No unnecessary delegation.' : (run?.mode || state.mode) === 'review' ? 'A second provider checks the result independently.' : 'Independent research in parallel. One final agent brings it together.';
  if ((run?.mode || state.mode) === 'builders') $('#graph-caption').textContent = 'Separate builder branches → combined review → apply the exact revision you inspected.';
  updateElapsed();
}
function updateElapsed() {
  const r = state.current; if (!r) { $('#elapsed').textContent = '—'; return; }
  const seconds = Math.max(0,Math.floor(((r.finishedAt || Date.now()) - r.startedAt)/1000));
  $('#elapsed').textContent = `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
}
function showDialog(title, body, meta = '') { $('#inspect-title').textContent = title; $('#inspect-body').textContent = body; $('#inspect-meta').textContent = meta; if (!$('#inspect').open) $('#inspect').showModal(); }
function inspectNode(id) {
  const run = state.current;
  if (id === 'brief') { showDialog('The brief', run?.task || $('#task').value || 'Describe the outcome you want in the brief below.', run?.root || state.root); return; }
  if (id === 'outcome') { showDialog('The outcome', run?.result || run?.error || 'Your final answer will appear when the mission finishes.'); return; }
  const a = [...(run?.agents || [])].reverse().find(a => a.id === id || a.id.startsWith(id + '-fallback'));
  if (!a) { showDialog('A focused assignment', 'This is a workflow preview. Start a mission to inspect the agent’s real output, tools, session ID, and usage.'); return; }
  const meta = `${a.provider} · ${a.status}${a.usage?.reported ? ` · ${fmt(a.usage.input)} input / ${fmt(a.usage.output)} output / ${fmt(a.usage.cached)} cached` : ''}`;
  showDialog(a.title, (a.text || a.error || 'Working…') + (a.routingReason ? '\n\nRouting: ' + a.routingReason : '') + (a.root ? '\n\nWorkspace: ' + a.root : '') + (a.sessionId ? '\n\nProvider session: ' + a.sessionId : '') + (a.denials?.length ? '\n\nDenied tools: ' + a.denials.join(', ') : ''), meta);
}
function renderOutput() {
  const r = state.current; if (!r) return;
  const output = $('#result'); output.replaceChildren();
  const add = (text, tag = 'div') => { const node = document.createElement(tag); node.textContent = text; output.appendChild(node); };
  if (r.demo) add('SIMULATION · NO MODEL USAGE', 'h3');
  if (r.result) add(r.result);
  else if (r.error) add(r.error);
  else {
    const last = [...r.events].reverse().find(e => e.type === 'agent.message');
    add(last?.message || 'Your mission is in progress. Select an agent node to inspect it, or switch to Activity for live updates.');
  }
  if (r.review) { add('Independent review', 'h3'); add(r.review); }
  const denied = (r.agents || []).flatMap(a => a.denials || []);
  if (denied.length) { add('Checks or tools needing attention', 'h3'); add('The CLI denied these tools: ' + [...new Set(denied)].join(', ') + '. Inspect the agent’s evidence before relying on its result.'); }
  if (r.error && r.result) { add('Run issue', 'h3'); add(r.error); }
  $('#event-count').textContent = r.events.length;
  const panel = $('#activity'), atBottom = panel.scrollHeight-panel.scrollTop-panel.clientHeight < 80;
  panel.innerHTML = r.events.slice(-150).reverse().map(e => `<div class="event-row"><span class="event-time">${new Date(e.time).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'})}</span><div class="event-text"><span class="event-type">${esc(e.agentId || e.type)}</span>${esc(e.message || e.type.replaceAll('.',' '))}</div></div>`).join('');
  if (atBottom) panel.scrollTop = 0;
}
function renderUsage() {
  $('#usage-cards').innerHTML = ['codex','claude'].map(p => {
    const s = state.stats[p] || {}, ratio = s.input ? Math.round(s.cached/s.input*100) : 0;
    const limit = state.limits[p], paused = limit?.until > Date.now();
    return `<article class="panel usage-card"><div class="usage-card-head"><h2 class="${p === 'codex' ? 'teal' : 'orange'}">${p === 'codex' ? 'Codex' : 'Claude Code'}</h2><span class="badge subtle">${state.connections[p]?.ready ? 'CONNECTED' : 'LOGIN NEEDED'}</span></div><div class="quota-note">Subscription headroom: not exposed by this integration</div><div class="usage-stats"><div class="cache-ring ${p}" style="--angle:${Math.min(100,ratio)*3.6}deg" title="Reported cached-input share"><span>${ratio}%</span></div><div class="usage-numbers"><div><span>Input tokens</span><b>${fmt(s.input)}</b></div><div><span>Output tokens</span><b>${fmt(s.output)}</b></div><div><span>Cached input</span><b>${fmt(s.cached)}</b></div><div><span>Calls today (rolling 24h)</span><b>${fmt(s.recentCalls)}</b></div></div></div><p class="micro">Ring = cached share of input. ${paused ? `Paused until ${new Date(limit.until).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}. ${esc(limit.reason)}` : 'Available for automatic routing when signed in.'}</p><div class="pause-controls"><button class="button secondary small" data-pause="${p}" data-minutes="60">Pause 1 hour</button><button class="button secondary small" data-pause="${p}" data-minutes="0">Make available</button></div></article>`;
  }).join('');
  $$('[data-pause]').forEach(b => b.onclick = guard(async () => { state.limits = await api('pause',b.dataset.pause,Number(b.dataset.minutes)); renderUsage(); renderConnections(); }));
  const days = (state.dailyUsage || []).map(d => ({ ...d, date: new Date(d.date) }));
  const max=Math.max(1,...days.flatMap(d=>[d.codex,d.claude]));
  $('#usage-chart').innerHTML=days.map(d=>`<div class="day-bar"><span class="day-value">${compact(d.codex+d.claude)}</span><div class="bars"><i style="height:${d.codex/max*100}%" title="Codex: ${fmt(d.codex)}"></i><i style="height:${d.claude/max*100}%" title="Claude: ${fmt(d.claude)}"></i></div><span class="day-label">${d.date.toLocaleDateString([],{weekday:'short'})}</span></div>`).join('');
  $('#balance').value = state.settings.codexWeight ?? 50; updateBalance();
}
function updateBalance() { $('#codex-share').textContent=$('#balance').value+'%';$('#claude-share').textContent=(100-Number($('#balance').value))+'%'; }
function renderHistory() {
  $('#history-list').innerHTML = state.runs.length ? state.runs.map(r=>`<button class="panel history-row" data-run="${esc(r.id)}"><span class="${r.demo ? 'orange' : 'teal'}">${r.demo?'▷':'↗'}</span><div><div class="history-title">${esc(r.task)}</div><div class="history-meta">${new Date(r.startedAt).toLocaleString()} · ${esc(r.mode)} · ${r.agents.length} agents${r.demo?' · SIMULATION':''}</div></div><span class="history-state ${r.status==='failed'?'failed':''}">${esc(r.status.replaceAll('_',' '))}</span><span>→</span></button>`).join('') : '<div class="panel usage-intro"><h2>Your first mission is ahead of you.</h2><p>Completed, failed, and cancelled runs will be kept here. Try the demo to explore.</p></div>';
  $$('[data-run]').forEach(b=>b.onclick=()=> { if(state.active){toast('Finish or stop the current mission before opening another run.');return;}state.current=state.runs.find(r=>r.id===b.dataset.run);switchView('mission');renderGraph();renderOutput();updateControls(); });
}
function populateSettings() { for(const [key,value] of Object.entries(state.settings)){const el=$('#settings-form').elements.namedItem(key);if(el)el.value=value;} }
async function refreshSnapshot() {
  const data=await api('snapshot');state.settings=data.settings;state.stats=data.stats;state.limits=data.limits;state.runs=data.runs;state.active=data.active;state.dailyUsage=data.dailyUsage;state.checkpoints=data.checkpoints;state.ratings=data.ratings;
  if(!state.root)state.root=data.root;
  if(data.current && (!state.current || state.current.id===data.current.id || data.active))state.current=data.current;
  renderMetrics();renderConnections();updateControls();
  if(state.view==='usage')renderUsage();
  if(state.view==='history')renderHistory();
}
async function start(demo=false) {
  if(state.active)return;
  if(!state.root){const root=await api('chooseFolder');if(!root)return;state.root=root;updateControls();}
  const req=request(demo);
  await api('preview',req);
  state.current=null;state.active=true;updateControls();
  try {await api('run',req);}catch(e){state.active=false;updateControls();throw e;}
}
$$('.nav').forEach(b=>b.onclick=()=>switchView(b.dataset.view));
$$('.mode').forEach(b=>b.onclick=()=>{state.mode=b.dataset.mode;state.current=null;$('#result').innerHTML=emptyOutput;$('#activity').replaceChildren();$('#event-count').textContent='0';$$('.mode').forEach(m=>m.classList.toggle('selected',m===b));renderGraph();updateControls();});
$$('.tab').forEach(b=>b.onclick=()=>{$$('.tab').forEach(t=>t.classList.toggle('active',b===t));$('#result').classList.toggle('hidden',b.dataset.tab!=='result');$('#activity').classList.toggle('hidden',b.dataset.tab!=='activity');});
$('#workspace').onclick=guard(async()=>{const root=await api('chooseFolder');if(root&&root!==state.root){state.root=root;state.files=[];}updateControls();});
$('#attach').onclick=guard(async()=>{if(!state.root)throw new Error('Choose a project folder first.');state.files=[...new Set([...state.files,...await api('chooseFiles',state.root)])];updateControls();});
$('#clear-files').onclick=()=>{state.files=[];updateControls();};
$('#write').onchange=updateControls;
$('#run').onclick=guard(()=>start());
$('#demo').onclick=guard(()=>start(true));
$('#cancel').onclick=guard(async()=>{await api('cancel');toast('Stopping agents…');});
$('#preview').onclick=guard(async()=>{const p=await api('preview',request());showDialog('Prepared prompt',p.prompt,`${fmt(p.chars)} characters · ~${fmt(p.estimatedTokens)} estimated prompt tokens (rough 4 chars/token) · ${p.maxCalls} planned calls${p.warnings.length?' · '+p.warnings.join(' '):''}`);});
$('#close-dialog').onclick=()=>$('#inspect').close();
$('#inspect').onclick=e=>{if(e.target===$('#inspect'))$('#inspect').close();};
$('#refresh').onclick=guard(async()=>{$('#refresh').disabled=true;try{state.connections=await api('connections');renderConnections();if(state.view==='usage')renderUsage();}finally{$('#refresh').disabled=false;}});
$('#export').onclick=guard(async()=>{if(state.current){const file=await api('exportRun',state.current.id);if(file)toast('Run exported to '+file);}});
$('#balance').oninput=updateBalance;
$('#save-balance').onclick=guard(async()=>{state.settings=await api('saveSettings',{...state.settings,codexWeight:Number($('#balance').value)});toast('Routing preference saved.');});
$('#settings-form').onsubmit=guard(async e=>{e.preventDefault();const v={...state.settings};for(const [key,value]of new FormData(e.target))v[key]=['effort','codexModel','claudeModel','routingPolicy'].includes(key)?value:Number(value);state.settings=await api('saveSettings',v);updateControls();if(!state.current)renderGraph();toast('Settings saved. They apply to the next mission.');});
$('#open-data').onclick=guard(()=>api('openData'));
document.addEventListener('keydown',guard(async e=>{if((e.metaKey||e.ctrlKey)&&e.key==='Enter'&&!$('dialog[open]')&&state.view==='mission'){e.preventDefault();await start();}}));
window.duet.onEvent(guard(async update=>{
  if(update.fatal){state.active=false;updateControls();toast(update.fatal,true);return;}
  state.current=update.run;state.active=update.event.type!=='run.finished';
  if(update.event.type==='run.started')switchView('mission');
  renderGraph();renderOutput();updateControls();
  if(update.event.type==='run.finished'){await refreshSnapshot();toast(state.current.status==='completed'?'Mission complete.':`Mission ${state.current.status.replaceAll('_',' ')}.`,['failed','interrupted'].includes(state.current.status));}
}));
setInterval(updateElapsed,1000);
guard(async()=>{await refreshSnapshot();populateSettings();renderGraph();if(state.current)renderOutput();state.connections=await api('connections');renderConnections();})() ;
