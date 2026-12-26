# Duet

Duet is a macOS app for running Codex and Claude Code on one project. Ask one CLI to review the other's answer, split a change between two Git worktrees, or pick up a task from an editable checkpoint.

The Electron app runs a local Node.js orchestrator. Each CLI uses its own subscription login and sends work to its provider. Duet has no hosted backend.

## Try the orchestration tests

With Node.js, npm and Git on macOS, run these commands from the repository root. The tests use built-in Node modules, temporary Git repositories and simulated providers. They need neither an Electron install nor a model account.

```sh
npm run check
npm test
```

[The integration tests](test/features.test.cjs) exercise the full builder workflow, including overlapping edits, an original branch that moves during review, and an ignored file that would be overwritten. [The routing tests](test/routing.test.cjs) exercise provider outages, rate limits and automatic retries.

## Run the desktop app

Use Node.js 22.12 or newer for the desktop dependencies.

```sh
npm ci
npm start
```

Choose **Explore a demo** to see a simulated team without model calls or edits. For real tasks, install the CLIs you want to use and sign in with `codex login` or `claude auth login`. **Second opinion** needs both. Duet checks subscription status through each CLI and strips API-key and custom endpoint overrides from its child environment. Provider usage limits and extra-usage settings still apply.

| Workflow | What runs | Planned calls |
| --- | --- | --- |
| Solo | One agent answers or edits | 1 |
| Second opinion | One agent does the work, the other provider reviews it read-only | 2 |
| Small team | A planner, one or two parallel read-only researchers, then a single final agent | 3–4 |
| Isolated builders | A planner, one or two parallel writers in separate worktrees, then a read-only reviewer | 3–4 |

## How a build reaches your branch

1. Select the root of a clean Git repository on a branch with at least one commit. Submodules are unsupported. Enable file edits and choose **Isolated builders**.
2. [The conductor](src/engine.cjs) asks for independent assignments and starts each builder at the same commit. Ignored files and local dependencies stay behind.
3. [The Git adapter](src/worktrees.cjs) commits each builder's changes and cherry-picks them into a separate integration worktree. A conflict leaves the original workspace untouched and preserves the builder branches. Duet disables Git hooks and commit signing for its own bookkeeping operations.
4. A read-only reviewer inspects the combined change. Open **Review diff** to inspect it yourself. **Apply to original branch** fast-forwards to the reviewed commit only if both worktrees are clean and the original and integration branches still match the expected revisions. Ignored-file collisions block the merge.

Duet retains worktrees for inspection. Use Git to remove them when finished. Stopping a run terminates active CLI process groups. Edits already made remain on disk.

## Routing and limits

- **Auto balance** uses dispatch counts over the last 24 hours. A provider at 0% receives no automatic calls, including retries. An explicit provider choice or the second reviewer can still select it.
- A reported rate limit pauses that provider locally for 15 minutes. An automatic read-only stage may try the other eligible provider once, adding one call. Editing stages never retry automatically.
- [Optional rating-based routing](src/learning.cjs) uses **Accepted** and **Needs work** ratings for the same task type and agent role. It prefers project-specific evidence when each provider has two ratings, then falls back to ratings across projects. A smoothed acceptance rate can shift the target by up to 15 percentage points.
- The soft budget checks reported input plus output before later stages start. Cached input counts once. Concurrent work can overshoot, and failed calls may omit usage. The totals cover calls made through Duet.

## Context and privacy

Edits start disabled. Codex uses a read-only or workspace-write sandbox. Claude uses restricted Read, Glob and Grep tools, adding Edit and Write for editing tasks. The Claude tool set excludes shell access, so run checks separately when needed.

Attach up to 12 text files. [Context preparation](src/core.cjs) rejects paths outside the workspace and common credential filenames, deduplicates content, and marks shortened excerpts. Inspect the prompt preview before sending sensitive project material.

To switch providers after a run, select an agent output, choose **Save checkpoint**, edit the note and choose **Prepare continuation**. [Checkpoints](src/checkpoints.cjs) start a fresh Solo task in the source workspace with edits off. For an isolated builder this is its retained worktree. Later edits there do not update an existing integration branch.

Run history, prompts, model outputs, tool summaries, session IDs, settings, ratings, checkpoints and worktrees live under `~/Library/Application Support/Duet/data`. Treat that directory and exported runs as private project data.

## Additional checks

After `npm ci`, run `node scripts/desktop-qa.cjs` and `node scripts/features-qa.cjs` to exercise the Electron UI without model calls. The separate `scripts/live-smoke.cjs` and `scripts/features-live-smoke.cjs` scripts **use real subscription calls**.

`npm run package` builds a local macOS arm64 app without notarization. The project originally targeted Codex CLI 0.154.0, Claude Code 2.1.270 and Electron 44.4.1.

## Interface references

- [Codex noninteractive execution](https://learn.chatgpt.com/docs/non-interactive-mode) and [authentication](https://learn.chatgpt.com/docs/auth)
- [Claude Code programmatic execution](https://code.claude.com/docs/en/headless) and [authentication](https://code.claude.com/docs/en/authentication)
- [Git worktrees](https://git-scm.com/docs/git-worktree) and [merge](https://git-scm.com/docs/git-merge)
- [Electron context isolation](https://www.electronjs.org/docs/latest/tutorial/context-isolation)
