const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const { CATEGORIES, routingSettings } = require('./learning.cjs');
const { getCheckpoint } = require('./checkpoints.cjs');
const { createIsolation, addWorktree, snapshotWorker, combine } = require('./worktrees.cjs');
const { PROVIDERS, safeText, clip, subscriptionEnv, binary, normalizeUsage, classifyError,
  chooseProvider, buildContext, promptFor, parsePlan } = require('./core.cjs');

async function connections() {
  const env = subscriptionEnv();
  return Object.fromEntries(await Promise.all(PROVIDERS.map(async provider => {
    const bin = binary(provider, env);
    if (!bin) return [provider, { ready: false, installed: false, detail: 'CLI not installed' }];
    try {
      const args = provider === 'codex' ? ['login', 'status'] : ['auth', 'status'];
      const r = await exec(bin, args, { env, timeout: 15000, maxBuffer: 65536 });
      if (provider === 'codex') {
        const ready = /logged in using chatgpt/i.test(r.stdout + r.stderr);
        return [provider, { installed: true, ready, detail: ready ? 'ChatGPT subscription' : 'Sign in with ChatGPT', bin }];
      }
      const data = JSON.parse(r.stdout);
      const ready = data.loggedIn === true && data.authMethod === 'claude.ai' && data.apiProvider === 'firstParty';
      return [provider, { installed: true, ready, detail: ready ? `Claude ${data.subscriptionType || 'subscription'}` : 'Sign in with your Claude subscription', bin }];
    } catch { return [provider, { installed: true, ready: false, detail: 'Login unavailable; open the CLI to sign in', bin }]; }
  })));
}
function argsFor(provider, { write, settings, schemaPath }) {
  if (provider === 'codex') {
    const args = ['exec', '--json', '--color', 'never', '--skip-git-repo-check', '--ignore-user-config',
      '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"',
      '-c', 'approval_policy="never"', '-c', 'features.multi_agent=false',
      '-c', `model_reasoning_effort="${settings.effort}"`, '--sandbox', write ? 'workspace-write' : 'read-only'];
    if (settings.codexModel) args.push('--model', settings.codexModel);
    if (schemaPath) args.push('--output-schema', schemaPath);
    args.push('-');
    return args;
  }
  const tools = write ? 'Read,Glob,Grep,Edit,Write' : 'Read,Glob,Grep';
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--restricted',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--settings', '{"forceLoginMethod":"claudeai","disableAllHooks":true}',
    '--tools', tools, '--allowedTools', tools, '--permission-mode', write ? 'acceptEdits' : 'dontAsk',
    '--permission-prompts', 'none', '--effort', settings.effort];
  if (settings.claudeModel) args.push('--model', settings.claudeModel);
  if (schemaPath) args.push('--json-schema', fs.readFileSync(schemaPath, 'utf8'));
  return args;
}
class EventParser {
  constructor(provider, notify = () => {}) {
    this.provider = provider; this.notify = notify; this.text = ''; this.sessionId = null;
    this.usage = normalizeUsage(provider); this.error = ''; this.completed = false; this.denials = [];
  }
  accept(e) {
    if (!e || typeof e !== 'object') return;
    if (this.provider === 'codex') {
      if (e.type === 'thread.started') this.sessionId = e.thread_id;
      if (e.type === 'item.completed' && e.item?.type === 'agent_message') {
        this.text = e.item.phase === 'final_answer' ? (e.item.text || '') : clip(this.text + (this.text ? '\n\n' : '') + (e.item.text || ''), 100000);
        this.notify('message', clip(e.item.text || '', 1200));
      }
      if (e.type === 'item.started' && ['command_execution', 'mcp_tool_call', 'file_change', 'web_search'].includes(e.item?.type))
        this.notify('tool', e.item.type === 'command_execution' ? clip(e.item.command || 'Command', 250) : e.item.type);
      if (e.type === 'turn.completed') { this.usage = normalizeUsage('codex', e.usage); this.completed = true; }
      if (e.type === 'turn.failed') this.error = e.error?.message || 'Codex turn failed';
      if (e.type === 'error') this.lastError = e.message || e.error?.message || 'Codex error';
    } else {
      if (e.session_id) this.sessionId = e.session_id;
      if (e.type === 'assistant') for (const c of e.message?.content || []) {
        if (c.type === 'text') this.notify('message', clip(c.text || '', 1200));
        if (c.type === 'tool_use') this.notify('tool', `${c.name}${c.input?.file_path ? ': ' + c.input.file_path : ''}`);
      }
      if (e.type === 'result') {
        this.completed = true;
        this.text = e.structured_output ? JSON.stringify(e.structured_output) : String(e.result || '');
        this.usage = normalizeUsage('claude', e.usage);
        this.denials = (e.permission_denials || []).map(d => d.tool_name || d.tool || 'tool');
        if (e.is_error || e.subtype && e.subtype !== 'success') this.error = e.errors?.join('\n') || e.result || e.subtype || 'Claude task failed';
      }
    }
  }
}
function stopProcess(child) {
  if (!child.pid) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
}
async function invoke(provider, options) {
  const env = subscriptionEnv();
  const bin = options.bin || binary(provider, env);
  if (!bin) throw new Error(`${provider} CLI is not installed.`);
  if (options.signal?.aborted) return { error: 'Cancelled', errorType: 'cancelled', usage: normalizeUsage(provider), text: '' };
  return new Promise(resolve => {
    const parser = new EventParser(provider, options.notify);
    const child = spawn(bin, argsFor(provider, options), { cwd: options.root, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '', stderr = '', stopped = '', timer, killTimer, done = false;
    const cancel = () => { stopped = 'cancelled'; stop(); };
    const stop = () => {
      stopProcess(child);
      killTimer ||= setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 2000);
    };
    const finish = (code, spawnError) => {
      if (done) return; done = true;
      clearTimeout(timer); clearTimeout(killTimer); options.signal?.removeEventListener('abort', cancel);
      if (buffer.trim()) { try { parser.accept(JSON.parse(buffer)); } catch {} }
      let error = spawnError?.message || parser.error;
      if (stopped) error = stopped === 'cancelled' ? 'Cancelled by you.' : stopped === 'protocol' ? 'Provider output exceeded the per-event size limit.' : 'Agent reached its time limit.';
      if (!error && (code !== 0 || !parser.completed)) error = parser.lastError || stderr || `CLI exited without a completed result (exit ${code}).`;
      if (!error && !parser.text.trim()) error = 'Provider returned no final answer.';
      resolve({ text: safeText(parser.text), usage: parser.usage, sessionId: parser.sessionId,
        denials: parser.denials, error: error ? clip(safeText(error), 3000) : null,
        errorType: error ? (stopped || classifyError(error)) : null });
    };
    child.on('error', e => finish(null, e));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {
      buffer += data;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        try { parser.accept(JSON.parse(line)); } catch {}
      }
      if (buffer.length > 4 * 1024 * 1024) { stopped = 'protocol'; stop(); }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-12000); });
    child.stdin.on('error', () => {});
    child.stdin.end(options.prompt);
    child.on('close', code => finish(code));
    timer = setTimeout(() => { stopped = 'timeout'; stop(); }, options.settings.timeoutMinutes * 60000);
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) cancel();
  });
}
function validateRequest(input) {
  if (!input || typeof input.task !== 'string' || !input.task.trim() || input.task.length > 24000) throw new Error('Enter a task between 1 and 24,000 characters.');
  if (typeof input.root !== 'string' || !fs.statSync(input.root).isDirectory()) throw new Error('Choose an existing workspace folder.');
  const root = fs.realpathSync(input.root);
  if (!['solo', 'review', 'team', 'builders'].includes(input.mode)) throw new Error('Unknown workflow.');
  if (!['auto', ...PROVIDERS].includes(input.provider)) throw new Error('Unknown provider.');
  if (input.acceptance && (typeof input.acceptance !== 'string' || input.acceptance.length > 8000)) throw new Error('Acceptance criteria are too long.');
  if (input.files && (!Array.isArray(input.files) || input.files.length > 12 || input.files.some(f => typeof f !== 'string'))) throw new Error('Attach at most 12 text files.');
  if (input.category !== undefined && !CATEGORIES.includes(input.category)) throw new Error('Unknown task type.');
  if (input.checkpointId !== undefined && input.checkpointId !== null && (typeof input.checkpointId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.checkpointId))) throw new Error('Invalid checkpoint.');
  if (input.mode === 'builders' && !input.write && !input.demo) throw new Error('Enable file edits to use isolated builders.');
  if (input.checkpointId && input.mode !== 'solo') throw new Error('Continue checkpoints in Solo mode to avoid repeating the earlier team workflow.');
  return { task: input.task.trim(), root, mode: input.mode, provider: input.provider, write: input.write === true,
    acceptance: input.acceptance || '', files: input.files || [], demo: input.demo === true, category: input.category || 'general', checkpointId: input.checkpointId || null };
}
function preview(input, settings, store) {
  const request = validateRequest(input);
  const context = buildContext(request.root, request.files, settings.contextChars);
  const checkpoint = request.checkpointId ? getCheckpoint(store, request.checkpointId) : null;
  if (checkpoint && fs.realpathSync(checkpoint.root) !== request.root) throw new Error('Use the checkpoint’s workspace; choose a new brief to work elsewhere.');
  const prompt = promptFor({ ...request, context: context.text, handoff: checkpoint?.text || '', effort: settings.effort });
  return { prompt, chars: prompt.length, estimatedTokens: Math.ceil(prompt.length / 4), warnings: context.warnings,
    maxCalls: ['team', 'builders'].includes(request.mode) ? settings.maxWorkers + 2 : request.mode === 'review' ? 2 : 1,
    ...context, text: undefined };
}
function lockWorkspace(store, root) {
  const directory = path.join(store.dir, 'locks'); fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, crypto.createHash('sha256').update(root).digest('hex') + '.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 }); return () => { try { fs.unlinkSync(file); } catch {} }; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(fs.readFileSync(file, 'utf8'));
      let alive = true;
      if (!Number.isInteger(pid) || pid <= 0) throw new Error('Invalid workspace lock. Inspect the Duet data folder.');
      try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; }
      if (alive) throw new Error('Another Duet run is using this workspace. Stop it before starting another.');
      fs.unlinkSync(file);
    }
  }
  throw new Error('Could not lock the workspace.');
}
class Conductor {
  constructor(store, notify = () => {}, deps = {}) { this.store = store; this.notify = notify; this.invoke = deps.invoke || invoke; this.connections = deps.connections || connections; }
  cancel() { this.controller?.abort(); }
  async run(input) {
    if (this.active) throw new Error('A run is already active.');
    const request = validateRequest(input), settings = this.store.settings();
    const checkpoint = request.checkpointId ? getCheckpoint(this.store, request.checkpointId) : null;
    if (checkpoint && fs.realpathSync(checkpoint.root) !== request.root) throw new Error('Checkpoint workspace does not match this mission.');
    const context = buildContext(request.root, request.files, settings.contextChars);
    const unlock = lockWorkspace(this.store, request.root);
    this.active = true; this.controller = new AbortController();
    const run = { ...request, id: crypto.randomUUID(), startedAt: Date.now(), status: 'running', agents: [], events: [],
      context: { attachedChars: context.attachedChars, originalChars: context.originalChars, warnings: context.warnings }, settings, result: '', review: '', parentRunId: checkpoint?.parentRunId || null };
    if (checkpoint) run.checkpointText = checkpoint.text;
    this.current = run;
    const emit = (type, data = {}) => {
      const event = { time: Date.now(), type, ...data };
      run.events.push(event); if (run.events.length > 1500) run.events.splice(0, 1);
      this.store.saveRun(run); this.notify({ runId: run.id, event, run });
    };
    const tokenTotal = () => run.agents.reduce((n, a) => n + (a.usage?.input || 0) + (a.usage?.output || 0), 0);
    let ready, dispatch, schemaPath;
    try {
      emit('run.started');
      if (request.demo) return await this.demo(run, emit);
      ready = await this.connections();
      const recent = this.store.stats(); dispatch = { codex: recent.codex.recentCalls, claude: recent.claude.recentCalls };
      const select = (requested = 'auto', exclude = [], role = 'analyst') => {
        const learned = routingSettings(this.store, settings, request.category, role, request.root);
        return { provider: chooseProvider({ requested, ready, usage: dispatch, settings: learned.settings, limits: this.store.limits(), exclude }), reason: requested === 'auto' ? learned.reason : 'Provider selected explicitly.' };
      };
      const call = async ({ id, title, role, task, write = false, provider = 'auto', handoff = '', schema = false, root = request.root }) => {
        if (this.controller.signal.aborted) throw new Error('Cancelled by you.');
        if (tokenTotal() >= settings.softTokenBudget) throw new Error('Soft token budget reached. Remaining stages were not started.');
        const selection = select(provider, [], role), selected = selection.provider;
        const attempt = async (p, suffix = '') => {
          dispatch[p]++;
          const prompt = promptFor({ task, role, write, context: context.text, acceptance: request.acceptance, handoff, effort: settings.effort });
          const agent = { id: id + suffix, title, role, provider: p, write, root, routingReason: selection.reason, status: 'running', startedAt: Date.now(), promptChars: prompt.length };
          run.agents.push(agent); emit('agent.started', { agentId: agent.id, provider: p, message: title });
          emit('routing.selected', { agentId: agent.id, message: selection.reason });
          let result;
          try { result = await this.invoke(p, { root, prompt, write, settings,
            schemaPath: schema ? schemaPath : undefined, signal: this.controller.signal,
            notify: (kind, message) => emit(`agent.${kind}`, { agentId: agent.id, message: safeText(message) }) }); }
          catch (error) { result = { error: error.message, errorType: 'provider', text: '', usage: normalizeUsage(p) }; }
          Object.assign(agent, result, { status: result.error ? 'failed' : 'completed', finishedAt: Date.now() });
          emit(result.error ? 'agent.failed' : 'agent.completed', { agentId: agent.id, message: result.error || title });
          if (result.errorType === 'rate_limit') {
            this.store.pause(p, Date.now() + 15 * 60000, 'Rate limit reported. 15-minute local cooldown; actual provider reset may differ.');
            emit('provider.paused', { provider: p, message: 'Rate limit: paused for 15 minutes. You can adjust this in Connections.' });
          }
          return agent;
        };
        let result = await attempt(selected);
        // Only retry a read-only stage after an explicit quota error, once, with the other account.
        if (!write && provider === 'auto' && result.errorType === 'rate_limit' && !this.controller.signal.aborted) {
          let alternate; try { alternate = select('auto', [selected], role).provider; } catch {}
          if (alternate && tokenTotal() < settings.softTokenBudget) {
            emit('agent.handoff', { message: `${selected} reached a limit; handing this read-only task to ${alternate}.` });
            result = await attempt(alternate, '-fallback');
          }
        }
        if (result.error) throw new Error(result.error);
        return result;
      };
      let handoff = checkpoint?.text || '';
      if (checkpoint) emit('checkpoint.loaded', { message: 'Starting a fresh provider session from your saved checkpoint. Prior progress will be verified before continuing.' });
      if (['team', 'builders'].includes(request.mode)) {
        const builders = request.mode === 'builders';
        if (builders) { run.isolation = await createIsolation(this.store, request.root, run.id); emit('branches.created', { message: 'Original branch pinned. Builder changes will remain isolated until you review and apply them.' }); }
        const schema = { type: 'object', properties: { tasks: { type: 'array', minItems: 1, maxItems: settings.maxWorkers,
          items: { type: 'object', properties: { title: { type: 'string' }, task: { type: 'string' } }, required: ['title', 'task'], additionalProperties: false } } }, required: ['tasks'], additionalProperties: false };
        schemaPath = path.join(this.store.dir, `plan-${run.id}.json`);
        fs.writeFileSync(schemaPath, JSON.stringify(schema), { mode: 0o600 });
        const planned = await call({ id: 'planner', title: 'Make a focused plan', role: 'planner', provider: request.provider, schema: true,
          task: `Create 1 to ${settings.maxWorkers} independent, non-overlapping ${builders ? 'IMPLEMENTATION tasks. Assign distinct file ownership in each task; each builder works from the same base in a separate branch. Avoid dependencies between builders. Ask builders to edit files and verify what they can, but never commit, switch branches, or modify Git history' : 'READ-ONLY research tasks that help a final agent complete the user task'}. Do not solve the task or make changes yourself. Return ONLY JSON matching {"tasks":[{"title":"short title","task":"self-contained bounded assignment"}]}. Include the necessary user intent in each assignment. Do not put secrets in assignments.\n\nUSER TASK:\n${request.task}` });
        const tasks = parsePlan(planned.text, settings.maxWorkers);
        if (builders) for (let i = 0; i < tasks.length; i++) {
          if (this.controller.signal.aborted) throw new Error('Cancelled by you.');
          const worker = await addWorktree(run.isolation, `builder-${i+1}`);
          run.isolation.workers.push(worker); emit('branch.ready', { message: worker.branch });
        }
        emit('plan.ready', { message: builders ? `${tasks.length} isolated builders; changes will be combined on a review branch.` : `${tasks.length} bounded research tasks; one final ${request.write ? 'implementer' : 'synthesizer'}.`, tasks });
        const results = await Promise.allSettled(tasks.map((t,i) => call({ ...t, id: builders ? `builder-${i+1}` : t.id, role: builders ? 'builder' : 'researcher', write: builders,
          root: builders ? run.isolation.workers[i].root : request.root, provider: request.provider,
          task: builders ? `${t.task}\n\nYou own only the assigned changes in this isolated worktree. Do not commit, merge, switch branches, or edit Git metadata. Duet will snapshot your changes. Follow repository instructions.` : t.task })));
        const failed = results.find(r => r.status === 'rejected');
        if (failed) throw failed.reason;
        const agents = results.map(r => r.value);
        handoff = agents.map(a => `${a.title} (${a.provider}):\n${clip(a.text, settings.handoffChars)}`).join('\n\n');
        run.handoff = { originalChars: agents.reduce((n,a) => n + a.text.length, 0), forwardedChars: handoff.length };
        emit('agent.handoff', { message: 'Research findings passed to the final agent as bounded excerpts.' });
        if (builders) {
          if (this.controller.signal.aborted) throw new Error('Cancelled by you.');
          for (let i = 0; i < agents.length; i++) { await snapshotWorker(run.isolation.workers[i], agents[i].title); emit('branch.saved', { message: run.isolation.workers[i].branch }); }
          const integration = await combine(run.isolation, () => emit('branches.integrating', { message: run.isolation.state }));
          const reviewer = await call({ id: 'implementer', title: 'Review combined changes', role: 'reviewer', root: integration.root,
            task: `Review the combined builder changes against the user task. Inspect the files and run non-mutating checks if available. Do not edit files. Clearly report defects, test limitations, and whether the task appears complete. The user will decide whether to apply this branch.\n\nUSER TASK:\n${request.task}`, handoff, provider: request.provider });
          run.result = reviewer.text; run.isolation.state = 'review_ready'; run.status = 'awaiting_apply';
          emit('branches.review_ready', { message: 'Combined branch ready for your diff review. Your original files are unchanged.' });
          return run;
        }
      }
      const main = await call({ id: 'implementer', title: request.write ? 'Build the solution' : 'Answer the task',
        role: request.write ? 'implementer' : 'analyst', task: request.task, provider: request.provider, write: request.write, handoff });
      run.result = main.text;
      if (request.mode === 'review') {
        if (tokenTotal() >= settings.softTokenBudget) { run.review = 'Review skipped: soft token budget reached.'; run.status = 'completed_with_warnings'; }
        else {
          const other = PROVIDERS.find(p => p !== main.provider);
          try {
            const reviewer = await call({ id: 'reviewer', title: 'Independent second opinion', role: 'reviewer', provider: other,
              task: `Review the prior agent's answer and relevant workspace evidence for this user task. Report only actionable issues with file paths, missing validation, and uncertainty. Do not change files. If none are found, say so.\n\nUSER TASK:\n${request.task}`,
              handoff: clip(main.text, settings.handoffChars) });
            run.review = reviewer.text;
          } catch (e) { run.review = 'Review incomplete: ' + e.message; run.status = 'completed_with_warnings'; emit('review.unavailable', { message: run.review }); }
        }
      }
      if (this.controller.signal.aborted) run.status = 'cancelled';
      else if (run.status === 'running') run.status = 'completed';
      return run;
    } catch (e) {
      run.status = this.controller.signal.aborted ? 'cancelled' : 'failed'; run.error = safeText(e.message);
      emit('run.error', { message: run.error }); return run;
    } finally {
      if (schemaPath) { try { fs.unlinkSync(schemaPath); } catch {} }
      run.finishedAt = Date.now(); emit('run.finished', { message: run.status });
      unlock(); this.active = false; this.controller = null;
    }
  }
  async demo(run, emit) {
    const stages = [
      { id: 'planner', title: 'Scope the task', provider: 'codex', role: 'planner' },
      { id: 'research-1', title: 'Trace the architecture', provider: 'codex', role: 'researcher' },
      { id: 'research-2', title: 'Inspect edge cases', provider: 'claude', role: 'researcher' },
      { id: 'implementer', title: 'Combine the findings', provider: 'claude', role: 'analyst' },
    ];
    const step = async stage => {
      const a = { ...stage, startedAt: Date.now(), status: 'running' }; run.agents.push(a); emit('agent.started', { agentId: a.id, message: a.title });
      await new Promise(resolve => {
        const done = () => { clearTimeout(timer); this.controller.signal.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, 1600); this.controller.signal.addEventListener('abort', done, { once: true });
        if (this.controller.signal.aborted) done();
      });
      a.status = this.controller.signal.aborted ? 'cancelled' : 'completed'; a.finishedAt = Date.now();
      emit('agent.' + a.status, { agentId: a.id, message: a.title });
    };
    await step(stages[0]);
    if (!this.controller.signal.aborted) await Promise.all(stages.slice(1,3).map(step));
    if (!this.controller.signal.aborted) { emit('agent.handoff', { message: 'Demo: concise findings flow to the final agent.' }); await step(stages[3]); }
    run.status = this.controller.signal.aborted ? 'cancelled' : 'completed';
    run.result = 'This was a simulated workflow. No model calls were made, no files were changed, and no usage was recorded.\n\nFor a real task, choose a workspace, describe the outcome, and press Run. Solo uses one agent; Review adds the other provider; Team makes a small research plan and combines the findings.';
    return run;
  }
}
module.exports = { connections, argsFor, EventParser, invoke, validateRequest, preview, lockWorkspace, Conductor };
