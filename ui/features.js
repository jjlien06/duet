// Desktop features share the renderer's local state and narrow preload API.
$('.work-grid').insertAdjacentHTML('afterend', `
  <section id="mission-tools" class="panel mission-tools hidden">
    <div class="panel-heading"><h2>Keep the useful work</h2><span class="micro">FEEDBACK · HANDOFFS · BRANCHES</span></div>
    <div class="mission-tools-body"><div class="agent-choice"><label for="feedback-agent">Agent output</label><select id="feedback-agent"></select><span id="rating-status" class="micro"></span></div>
      <div class="mission-actions"><button id="rate-good" class="button secondary small">✓ Accepted</button><button id="rate-bad" class="button secondary small">Needs work</button><button id="rate-clear" class="text-button">Clear rating</button><button id="checkpoint-new" class="button secondary small">⇄ Save checkpoint</button></div>
      <div id="branch-details"></div>
    </div>
  </section>`);
$('.composer-body').insertAdjacentHTML('afterbegin', '<div id="checkpoint-banner" class="checkpoint-banner hidden"><span></span><button id="detach-checkpoint" class="text-button">New brief ×</button></div>');
$('#view-usage').insertAdjacentHTML('beforeend', `<section class="panel learning-panel"><h2>Learning from your feedback</h2><p>Only your ratings count. A finished run is not automatically a success. Routing needs at least two ratings for each provider in the same task type and role, then adjusts the target by at most 15 percentage points.</p><div id="learning-signals"></div></section>`);
document.body.insertAdjacentHTML('beforeend', `
  <dialog id="checkpoint-dialog"><div class="dialog-header"><h2>Editable checkpoint</h2><button id="checkpoint-close" class="icon-button" aria-label="Close checkpoint">×</button></div><p id="checkpoint-meta" class="micro"></p><label class="sr-only" for="checkpoint-text">Progress to carry forward</label><textarea id="checkpoint-text" maxlength="24000"></textarea><p class="micro">This starts a fresh provider session with this note, not the full previous conversation. Review shortened evidence and update the next step before continuing. File edits start off.</p><div class="dialog-actions"><button id="checkpoint-save" class="button secondary">Save note</button><label>Continue with <select id="checkpoint-provider"><option value="codex">Codex</option><option value="claude">Claude</option></select></label><button id="checkpoint-use" class="button primary">Prepare continuation ↗</button></div></dialog>
  <dialog id="changes-dialog"><div class="dialog-header"><h2>Review isolated changes</h2><button id="changes-close" class="icon-button" aria-label="Close changes">×</button></div><p id="changes-meta" class="micro"></p><pre id="changes-diff"></pre><div class="dialog-actions"><span class="micro">Only this exact revision will be applied. No remote push.</span><button id="changes-apply" class="button primary">Apply to original branch</button></div></dialog>`);

let editingCheckpoint = null, reviewedProposal = null;
function selectedAgent() { return state.current?.agents.find(a => a.id === $('#feedback-agent').value); }
function renderFeatures() {
  const run = state.current, visible = run && !run.demo && !state.active && run.status !== 'running';
  $('#mission-tools').classList.toggle('hidden', !visible);
  $('#category').disabled = state.active;
  if (visible) {
    const selector = $('#feedback-agent');
    const previous = selector.dataset.runId === run.id ? selector.value : null;
    selector.dataset.runId = run.id;
    selector.innerHTML = run.agents.map(a => `<option value="${esc(a.id)}">${esc(a.title)} · ${esc(a.provider)} · ${esc(a.status)}</option>`).join('');
    selector.value = run.agents.some(a => a.id === previous) ? previous : run.agents.at(-1)?.id || '';
    renderRating();
    const iso = run.isolation;
    $('#branch-details').innerHTML = iso ? `<div class="branch-summary"><div><b>${esc(iso.state === 'applied' ? 'Applied to ' + iso.originalBranch : 'Isolated changes · ' + iso.state.replaceAll('_',' '))}</b><p class="micro">${esc(iso.originalBranch)} at ${esc(iso.base.slice(0,8))}${iso.conflicts?.length ? ' · Conflicts: ' + esc(iso.conflicts.join(', ')) : ''}</p></div>${['review_ready','applied'].includes(iso.state) ? '<button id="review-changes" class="button primary small">Review diff ↗</button>' : ''}</div><div class="branch-list">${iso.workers.map((w,i) => `<button class="text-button" data-open-branch="${i}">▱ ${esc(w.branch.split('/').at(-1))} ↗</button>`).join('')}${iso.integration ? '<button class="text-button" data-open-branch="integration">▱ integration ↗</button>' : ''}</div><p class="micro">Worktrees and commits are retained. Unfinished or conflicting work can be inspected in these folders. Duet never force-merges or automatically rewrites your original branch.</p>` : '';
    $$('[data-open-branch]').forEach(b => b.onclick = guard(() => api('openWorktree',run.id,b.dataset.openBranch === 'integration' ? 'integration' : Number(b.dataset.openBranch))));
    if ($('#review-changes')) $('#review-changes').onclick = guard(async () => {
      const proposal = await api('changes', run.id); reviewedProposal = { ...proposal, runId: run.id };
      $('#changes-meta').textContent = `${proposal.branch} → ${proposal.originalBranch} · revision ${proposal.head}\n${proposal.stat || 'No file changes.'}`;
      $('#changes-diff').textContent = proposal.diff || 'No file changes in this branch.';
      $('#changes-apply').disabled = proposal.applied;
      $('#changes-apply').textContent = proposal.applied ? 'Already applied' : 'Apply to original branch';
      $('#changes-dialog').showModal();
    });
  }
  const cp = (state.checkpoints || []).find(c => c.id === state.checkpointId);
  $('#checkpoint-banner').classList.toggle('hidden', !cp);
  if (cp) $('#checkpoint-banner span').textContent = `Continuing: ${cp.title}`;
  renderCheckpointList(); renderLearning();
}
function renderRating() {
  const agent = selectedAgent(), rating = state.ratings?.[`${state.current?.id}:${agent?.id}`];
  $('#rating-status').textContent = rating ? `You marked this ${rating.outcome === 'accepted' ? 'accepted' : 'needs work'}.` : 'Not rated. Ratings are private and stay on this Mac.';
  for (const id of ['rate-good','rate-bad','rate-clear']) $('#' + id).disabled = !agent || agent.status !== 'completed';
  $('#checkpoint-new').disabled = !agent;
  $('#rate-good').classList.toggle('rated', rating?.outcome === 'accepted');
  $('#rate-bad').classList.toggle('rated', rating?.outcome === 'rework');
}
async function rate(outcome) {
  state.ratings = await api('rate', state.current.id, selectedAgent().id, outcome);
  renderRating(); renderLearning(); toast(outcome === 'clear' ? 'Rating cleared.' : 'Feedback saved. Future automatic routing will use it when there is enough evidence.');
}
function renderLearning() {
  const groups = new Map();
  for (const r of Object.values(state.ratings || {})) {
    const key = r.category + ' / ' + r.role;
    if (!groups.has(key)) groups.set(key, {codex:{n:0,yes:0},claude:{n:0,yes:0}});
    const v = groups.get(key)[r.provider]; if (v) { v.n++; if(r.outcome==='accepted')v.yes++; }
  }
  $('#learning-signals').innerHTML = groups.size ? [...groups].map(([key,g]) => `<div class="learning-signal"><b>${esc(key)}</b><span class="micro">${g.codex.n >= 2 && g.claude.n >= 2 ? 'Enough ratings for a modest routing adjustment' : 'Gathering evidence · two ratings per provider needed'}</span>${['codex','claude'].map(p=>`<div class="signal-row"><span class="${p==='codex'?'teal':'orange'}">${p}</span><div class="signal-track"><i class="${p}" style="width:${g[p].n ? g[p].yes/g[p].n*100 : 0}%"></i></div><span>${g[p].yes} / ${g[p].n} accepted</span></div>`).join('')}</div>`).join('') : '<p class="micro">No ratings yet. After a real mission, select an agent output and mark it Accepted or Needs work. Nothing is inferred from demo runs.</p>';
}
function openCheckpoint(cp) {
  editingCheckpoint = cp;
  $('#checkpoint-text').value = cp.text;
  $('#checkpoint-meta').textContent = `${cp.root}\nFrom ${cp.provider} · saved ${new Date(cp.updatedAt).toLocaleString()}`;
  $('#checkpoint-provider').value = cp.provider === 'codex' ? 'claude' : 'codex';
  $('#checkpoint-dialog').showModal();
}
function renderCheckpointList() {
  $('#checkpoint-list').innerHTML = (state.checkpoints || []).length ? state.checkpoints.map(cp => `<button class="panel history-row" data-checkpoint="${esc(cp.id)}"><span class="teal">⇄</span><div><div class="history-title">${esc(cp.title)}</div><div class="history-meta">${esc(cp.provider)} · ${esc(cp.category)} · ${new Date(cp.updatedAt).toLocaleString()}</div><div class="micro">${esc(cp.root)}</div></div><span>Edit & continue →</span></button>`).join('') : '<div class="panel usage-intro"><h2>Save the progress worth keeping.</h2><p>Open a real run from History, select an agent output, and choose Save checkpoint. You can edit that note and continue with either provider, even after restarting Duet.</p></div>';
  $$('[data-checkpoint]').forEach(b => b.onclick = () => { if (state.active) { toast('Finish or stop the current mission first.'); return; } openCheckpoint(state.checkpoints.find(cp => cp.id === b.dataset.checkpoint)); });
}
async function saveNote() {
  const cp = await api('saveCheckpoint', editingCheckpoint.id, $('#checkpoint-text').value);
  state.checkpoints = [cp, ...(state.checkpoints || []).filter(c => c.id !== cp.id)]; editingCheckpoint = cp; renderCheckpointList(); return cp;
}
$('#feedback-agent').onchange = renderRating;
$('#rate-good').onclick = guard(() => rate('accepted'));
$('#rate-bad').onclick = guard(() => rate('rework'));
$('#rate-clear').onclick = guard(() => rate('clear'));
$('#checkpoint-new').onclick = guard(async () => { const cp = await api('createCheckpoint',state.current.id,selectedAgent().id);state.checkpoints=[cp,...(state.checkpoints||[])];renderCheckpointList();openCheckpoint(cp); });
$('#checkpoint-save').onclick = guard(async () => {await saveNote();toast('Checkpoint saved.');});
$('#checkpoint-close').onclick = () => $('#checkpoint-dialog').close();
$('#checkpoint-use').onclick = guard(async () => {
  const cp = await saveNote();
  state.checkpointId = cp.id; state.root = cp.root; state.files = []; state.mode = 'solo'; state.current = null;
  $('#task').value = 'Continue the remaining work from this checkpoint. Verify the current workspace and avoid repeating completed steps.';
  $('#acceptance').value = ''; $('#category').value = cp.category; $('#provider').value = $('#checkpoint-provider').value; $('#write').checked = false;
  $$('.mode').forEach(m => m.classList.toggle('selected',m.dataset.mode === 'solo'));
  $('#result').innerHTML = emptyOutput; $('#activity').replaceChildren(); $('#event-count').textContent='0';
  $('#checkpoint-dialog').close();switchView('mission');updateControls();renderGraph();toast('Continuation prepared. Review the brief and press Run when ready.');
});
$('#detach-checkpoint').onclick = () => {state.checkpointId=null;updateControls();toast('Checkpoint detached. You can start a new brief.');};
$('#changes-close').onclick = () => $('#changes-dialog').close();
$('#changes-apply').onclick = guard(async () => {
  const p = reviewedProposal; if (!p) return;
  $('#changes-apply').disabled=true;
  try {state.current=await api('apply',p.runId,p.head);$('#changes-dialog').close();await refreshSnapshot();renderGraph();renderOutput();toast('Reviewed branch applied. No remote changes were made.');}
  finally {$('#changes-apply').disabled=false;}
});
$('#category').onchange = updateControls;
// A continuation stays scoped to one fresh session; switching workflows explicitly detaches it.
$$('.mode').forEach(b => b.addEventListener('click', () => {
  state.checkpointId=null;
  if(b.dataset.mode==='builders')$('#write').checked=true;
  updateControls();
}));
