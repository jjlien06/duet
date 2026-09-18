const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);

async function git(root, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' };
  for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG|COMMON_DIR|NAMESPACE)/.test(key)) delete env[key];
  const { stdout } = await exec('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Duet', '-c', 'user.email=duet@localhost', '-C', root, ...args], { env, timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  return stdout.trimEnd();
}
async function clean(root) {
  if (await git(root, ['status', '--porcelain', '--untracked-files=all'])) throw new Error('Workspace has uncommitted changes. Commit or move them before isolated builds or applying a reviewed branch. Duet does not stash your work.');
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
    const file = await git(root, ['rev-parse', '--git-path', name]);
    if (fs.existsSync(path.resolve(root, file))) throw new Error('Finish the existing Git operation before using isolated builds.');
  }
}
async function repository(root) {
  let top;
  try { top = fs.realpathSync(await git(root, ['rev-parse', '--show-toplevel'])); }
  catch { throw new Error('Isolated builders need an existing Git repository with a commit.'); }
  if (top !== fs.realpathSync(root)) throw new Error('Choose the repository root for isolated builders.');
  await clean(root);
  let branch;
  try { branch = await git(root, ['symbolic-ref', '--short', 'HEAD']); }
  catch { throw new Error('Check out a branch before using isolated builders.'); }
  const base = await git(root, ['rev-parse', '--verify', 'HEAD']);
  if ((await git(root, ['ls-files', '--stage'])).split('\n').some(s => s.startsWith('160000 '))) throw new Error('Repositories with submodules are not supported by isolated builders yet.');
  return { root: top, base, originalBranch: branch };
}
async function createIsolation(store, root, runId) {
  const repo = await repository(root);
  const directory = path.join(store.dir, 'worktrees', runId);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return { ...repo, directory, workers: [], state: 'building', createdAt: Date.now() };
}
async function addWorktree(isolation, label) {
  if (!/^(builder-[12]|integration)$/.test(label)) throw new Error('Invalid worktree label');
  const branch = `duet/${path.basename(isolation.directory)}/${label}`;
  const root = path.join(isolation.directory, label);
  await git(isolation.root, ['worktree', 'add', '-b', branch, root, isolation.base]);
  return { root, branch, base: isolation.base };
}
async function snapshotWorker(worker, title) {
  if (await git(worker.root, ['symbolic-ref', '--short', 'HEAD']) !== worker.branch || await git(worker.root, ['rev-parse', 'HEAD']) !== worker.base)
    throw new Error('A builder changed Git history. Its worktree is preserved for manual inspection.');
  await git(worker.root, ['add', '-A', '--', '.']);
  const changed = await git(worker.root, ['diff', '--cached', '--name-only']);
  if (changed) await git(worker.root, ['commit', '-m', `Duet: ${title.slice(0, 120)}`]);
  worker.head = await git(worker.root, ['rev-parse', 'HEAD']);
  worker.changedFiles = changed ? changed.split('\n') : [];
  return worker;
}
async function combine(isolation, onUpdate = () => {}) {
  isolation.integration = await addWorktree(isolation, 'integration'); onUpdate();
  for (const worker of isolation.workers) {
    if (!worker.head || worker.head === isolation.base) continue;
    try { await git(isolation.integration.root, ['cherry-pick', worker.head]); }
    catch (error) {
      const conflicts = await git(isolation.integration.root, ['diff', '--name-only', '--diff-filter=U']).catch(() => '');
      // Only the integration worktree is aborted; each builder's commit is retained.
      await git(isolation.integration.root, ['cherry-pick', '--abort']).catch(() => {});
      isolation.state = 'conflict'; isolation.conflicts = conflicts.split('\n').filter(Boolean); onUpdate();
      throw new Error(`Branches could not be combined${conflicts ? ': ' + conflicts.replaceAll('\n', ', ') : ''}. Builder branches are preserved; the original workspace was not changed.`);
    }
  }
  isolation.integration.head = await git(isolation.integration.root, ['rev-parse', 'HEAD']);
  isolation.state = 'combined'; onUpdate();
  return isolation.integration;
}
async function changePreview(isolation) {
  if (!isolation?.integration?.head || !['review_ready', 'applied'].includes(isolation.state)) throw new Error('No reviewed integration branch is ready. Inspect the saved worktrees for incomplete builds.');
  const { root, head, branch } = isolation.integration;
  await clean(root);
  if (await git(root, ['rev-parse', 'HEAD']) !== head || await git(root, ['symbolic-ref', '--short', 'HEAD']) !== branch) throw new Error('The integration branch changed after review. Start a new review before applying it.');
  const diff = await git(root, ['diff', '--no-ext-diff', '--no-textconv', '--binary', isolation.base, head, '--']);
  const stat = await git(root, ['diff', '--no-ext-diff', '--no-textconv', '--stat', isolation.base, head, '--']);
  if (diff.length > 1500000) throw new Error('The diff is too large for in-app review. Inspect and integrate this branch with Git.');
  return { head, base: isolation.base, branch, diff, stat, originalBranch: isolation.originalBranch, applied: isolation.state === 'applied' };
}
async function applyReviewed(isolation, reviewedHead) {
  if (isolation.state !== 'review_ready') throw new Error('This branch is not awaiting application.');
  const proposal = await changePreview(isolation);
  if (proposal.head !== reviewedHead) throw new Error('The reviewed revision changed. Inspect the diff again.');
  await clean(isolation.root);
  if (await git(isolation.root, ['symbolic-ref', '--short', 'HEAD']) !== isolation.originalBranch || await git(isolation.root, ['rev-parse', 'HEAD']) !== isolation.base)
    throw new Error('Your original branch moved since the build. Duet will not overwrite it. Integrate the saved branch manually or start a new build.');
  await git(isolation.root, ['merge', '--ff-only', '--no-edit', '--no-autostash', '--no-overwrite-ignore', proposal.head]);
  isolation.state = 'applied'; isolation.appliedAt = Date.now();
  return isolation;
}
module.exports = { git, clean, repository, createIsolation, addWorktree, snapshotWorker, combine, changePreview, applyReviewed };
