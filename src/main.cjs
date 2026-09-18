const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Store, PROVIDERS } = require('./core.cjs');
const { Conductor, connections, preview, lockWorkspace } = require('./engine.cjs');
const { createCheckpoint, checkpoints, saveCheckpoint } = require('./checkpoints.cjs');
const { rateAgent } = require('./learning.cjs');
const { changePreview, applyReviewed } = require('./worktrees.cjs');

app.setName('Duet');
if (process.env.DUET_TEST_DATA) app.setPath('userData', process.env.DUET_TEST_DATA);
const single = app.requestSingleInstanceLock();
if (!single) app.quit();
let win, store, conductor, lastConnections = {}, root = '', applying = false;
const inspected = new Map();
const appURL = pathToFileURL(path.join(__dirname, '../ui/index.html')).href;
function snapshot() { return { settings: store.settings(), limits: store.limits(), stats: store.stats(), dailyUsage: store.dailyUsage(),
  runs: store.runs(), current: conductor.current || null, active: !!conductor.active || applying, connections: lastConnections, root,
  checkpoints: checkpoints(store), ratings: store.read('ratings', {}) }; }
function handle(name, handler) {
  ipcMain.handle('duet:' + name, async (event, data) => {
    if (event.senderFrame?.url !== appURL || event.sender !== win?.webContents) throw new Error('Untrusted caller');
    try { return { ok: true, value: await handler(data) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
}
function createWindow() {
  win = new BrowserWindow({ width: 1440, height: 960, minWidth: 1100, minHeight: 740, title: 'Duet',
    backgroundColor: '#0c1015', titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 22, y: 24 },
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_, __, callback) => callback(false));
  win.loadFile(path.join(__dirname, '../ui/index.html'));
  win.on('close', async event => {
    if (conductor?.active || applying) {
      event.preventDefault(); conductor.cancel();
      const timer = setInterval(() => { if (!conductor.active && !applying) { clearInterval(timer); win.destroy(); app.quit(); } }, 150);
    }
  });
}
app.whenReady().then(() => {
  store = new Store(path.join(app.getPath('userData'), 'data'));
  // Interrupted runs are preserved as such, rather than displayed as still active after a crash.
  for (const r of store.runs()) if (r.status === 'running') {
    r.status = 'interrupted'; r.finishedAt = Date.now();
    for (const a of r.agents || []) if (a.status === 'running') a.status = 'interrupted';
    store.saveRun(r);
  }
  root = store.read('workspace', {}).root || '';
  conductor = new Conductor(store, event => { if (win && !win.isDestroyed()) win.webContents.send('duet:event', event); });
  handle('snapshot', snapshot);
  handle('connections', async () => { lastConnections = await connections(); return lastConnections; });
  handle('folder', async () => {
    const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Choose your project workspace' });
    if (!result.canceled) {
      root = result.filePaths[0]; require('./core.cjs').atomicJSON(path.join(store.dir, 'workspace.json'), { root });
    }
    return root;
  });
  handle('files', async workspace => {
    if (typeof workspace !== 'string' || !fs.existsSync(workspace)) throw new Error('Choose a workspace first.');
    const result = await dialog.showOpenDialog(win, { defaultPath: workspace, properties: ['openFile', 'multiSelections'], title: 'Attach relevant text files' });
    return result.canceled ? [] : result.filePaths.map(f => path.relative(workspace, f));
  });
  handle('preview', request => preview(request, store.settings(), store));
  handle('run', async request => {
    if (conductor.active || applying) throw new Error('A task or branch application is already running.');
    preview(request, store.settings(), store);
    // Start synchronously through the first await; IPC returns immediately while events stream.
    conductor.run(request).catch(error => { if (!win.isDestroyed()) win.webContents.send('duet:event', { fatal: error.message }); });
    return { started: true };
  });
  handle('cancel', () => { conductor.cancel(); return true; });
  handle('settings', settings => store.saveSettings(settings));
  const findRun = id => { const run = store.runs(Infinity).find(r => r.id === id); if (!run) throw new Error('Run not found.'); return run; };
  handle('rate', ({ runId, agentId, outcome }) => {
    if (conductor.active || applying) throw new Error('Finish the active operation before rating a result.');
    return rateAgent(store, runId, agentId, outcome);
  });
  handle('checkpoint-create', ({ runId, agentId }) => {
    if (conductor.active || applying) throw new Error('Finish the active operation first.');
    return createCheckpoint(store, runId, agentId);
  });
  handle('checkpoint-save', ({ id, text }) => saveCheckpoint(store, id, text));
  handle('changes', async id => {
    if (conductor.active || applying) throw new Error('Finish the active operation first.');
    const run = findRun(id); const result = await changePreview(run.isolation); inspected.set(id, result.head); return result;
  });
  handle('apply', async ({ runId, head }) => {
    if (conductor.active || applying) throw new Error('Finish the active operation first.');
    if (inspected.get(runId) !== head) throw new Error('Inspect the changes before applying this revision.');
    const run = findRun(runId); const unlock = lockWorkspace(store, run.root); applying = true;
    try {
      await applyReviewed(run.isolation, head); run.status = 'applied'; store.saveRun(run); inspected.delete(runId);
      if (conductor.current?.id === runId) conductor.current = run;
      return run;
    } finally { applying = false; unlock(); }
  });
  handle('worktree-open', ({ runId, index }) => {
    const run = findRun(runId); const w = index === 'integration' ? run.isolation?.integration : run.isolation?.workers?.[index];
    if (!w || !fs.existsSync(w.root)) throw new Error('Worktree not found.'); return shell.openPath(w.root);
  });
  handle('pause', ({ provider, minutes }) => {
    if (!PROVIDERS.includes(provider) || !Number.isInteger(minutes) || minutes < 0 || minutes > 1440) throw new Error('Invalid pause');
    store.pause(provider, Date.now() + minutes * 60000, minutes ? 'Paused by you' : 'Available'); return store.limits();
  });
  handle('export', async id => {
    const run = findRun(id);
    const result = await dialog.showSaveDialog(win, { defaultPath: `duet-${id.slice(0,8)}.md`, filters: [{ name: 'Markdown', extensions: ['md'] }] });
    if (result.canceled) return null;
    const sections = [`# Duet run\n\n${run.task}`, `Status: ${run.status}\nWorkspace: ${run.root}`, `## Result\n\n${run.result || run.error || 'No final result.'}`,
      run.review ? `## Review\n\n${run.review}` : '', ...run.agents.map(a => `## ${a.title} · ${a.provider}\n\n${a.text || a.error || a.status}`)];
    fs.writeFileSync(result.filePath, sections.filter(Boolean).join('\n\n'), { mode: 0o600 }); return result.filePath;
  });
  handle('data', () => shell.openPath(store.dir));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Duet', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'quit' }] },
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }] },
  ]));
  createWindow();
  if (process.env.DUET_QA === '1') {
    win.webContents.on('did-finish-load', () => {
      win.webContents.openDevTools({ mode: 'detach', activate: false });
    });
  }
});
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => { if (conductor?.active || applying) { event.preventDefault(); conductor.cancel(); setTimeout(() => app.quit(), 250); } });
