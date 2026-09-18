# Duet 0.2

A local macOS desktop app that coordinates your existing Codex and Claude Code subscription logins. The desktop is an Electron application, with a local Node.js orchestrator. No hosted backend or model API keys are required.

## Start

Open `~/Applications/Duet.app`, choose a project folder, and enter your task. Start with **Solo** and leave file edits off when exploring a project. **Explore a demo** animates a simulated team without any model calls or edits.

From source:

```sh
cd ~/Developer/duet
npm ci
npm start
```

Both CLIs must be installed and signed in through their subscription login:

```sh
codex login
claude auth login
```

Duet checks `codex login status` and `claude auth status`. On macOS, Claude's Keychain credentials may be unavailable inside a development sandbox even when the normal desktop app can read them. Duet never extracts or stores account tokens. It strips API-key, custom endpoint, cloud-provider, and external OAuth environment overrides from child processes and requires subscription authentication. Each provider still controls its own plan limits and any account-level extra-usage settings. Duet does not pool allowances or promise that subscription access has zero incremental cost.

## Workflows

| Workflow | Behavior | Planned calls |
| --- | --- | --- |
| Solo | One agent handles the brief | 1 |
| Second opinion | One agent handles it, the other independently reviews | 2 |
| Small team | One planner creates 1–2 bounded research tasks; read-only researchers run in parallel; one final agent synthesizes or implements | 3–4 |
| Isolated builders | Planner assigns 1–2 independent builds in separate Git worktrees; Duet combines the commits; a read-only agent reviews the result | 3–4 |

Auto balance uses the last 24 hours of Duet dispatch counts and your chosen provider ratio. It does not treat tokens from different models as equal subscription quota units. Pinning a provider applies to team planning, research, and final work; Second opinion always requests the other provider for review.

Explicit rate-limit failures create a 15-minute local cooldown. This is a backoff, not an inferred provider reset time. Auto-routed read-only stages can fall back to the other ready provider once. Editing stages are never automatically replayed. Fallbacks can add calls beyond the planned count. You can pause or resume a provider yourself from Usage & balance.

## Prompt and usage controls

- Prompt preparation is deterministic and uses no additional model call. The original task and acceptance criteria are retained; role, evidence, verification, and concision instructions are added.
- Select up to 12 relevant text files. Attachments are deduplicated by content, limited in size, and excerpted within a character budget. Symlink escapes, paths outside the project, and common credential files are rejected.
- Agents are instructed to search selectively, avoid unnecessary delegation, and return concise findings. Repository instructions remain applicable.
- Research handoffs use bounded beginning/end excerpts. A shortening marker discloses omitted content, and complete outputs remain in run history. This is deterministic excerpting, not semantic compression or shared model memory.
- Reasoning effort, model overrides, per-agent timeouts, and research count are configurable. Empty model fields use each CLI's default; availability is determined by your provider account.
- The soft token budget checks reported input plus output before launching later stages. It cannot hard-limit a running inference call; parallel or in-flight calls can exceed it. Failed or cancelled calls may omit usage. The UI reports only returned usage, not estimated billing.
- Cached tokens are recorded separately but included in total input only once. No monetary savings or percentage of subscription remaining is inferred. Graph previews and demo activity are not real usage.
- Token estimates in the prompt preview use a rough four-character heuristic. CLI system prompts, repository instructions, tool results, and reasoning can add substantial usage beyond that preview.

## Files, tools, and cancellation

File edits are off by default. Codex uses its `read-only` or `workspace-write` sandbox, with noninteractive approval policy. Claude uses restricted mode with only Read, Glob, and Grep; enabling edits adds Edit and Write. Its restricted path does not expose a shell, so it may report that a test requires another tool. Codex can execute local checks within its sandbox. Duet never supplies permission-bypass flags. Both CLIs can still have administrator policies that limit access.

One mission per app and one Duet lock per workspace prevent concurrent missions from using the same folder. Small-team researchers are read-only; only the final agent receives write access. Isolated builders each receive a different worktree. Duet does not coordinate with unrelated editors or other applications. Closing the app or pressing Stop terminates active CLI process groups. Interrupted runs retain their evidence; cancelled edits are not rolled back automatically. A branch application already in progress finishes before the app closes.

## Isolated builders

Choose the root of a clean Git repository with at least one commit and an active branch. Select **Isolated builders**. Duet plans up to two independent implementation tasks, creates a branch and worktree for each, and runs builders in parallel. Each builder starts at the same commit; dependencies and ignored files are not copied from your original working directory. Repositories with submodules are not supported yet.

Duet snapshots each builder's edits into a local commit, then combines those commits in a separate integration worktree. Git hooks and commit signing are disabled for these harness bookkeeping operations. If a builder changes Git history itself, the harness stops for inspection. Merge conflicts preserve the builder branches and leave the original workspace untouched.

After the combined changes are reviewed, open **Review diff** beneath the output. **Apply to original branch** fast-forwards the exact revision you inspected. The original branch must still point to the starting commit and have no uncommitted changes. A modified integration tree, a different revision, conflicts, or ignored-file collisions block application. There is no automatic stash, force merge, or remote push. The model's review is evidence for your decision, not proof that the changes are correct.

Worktrees are retained in the local data directory so failed or partial work remains inspectable. The branch buttons open their folders. This release does not automatically clean them up; use standard Git worktree management when you have finished with them.

## Checkpoints and cross-provider continuation

Open a real finished, failed, or cancelled run. Select an agent output under **Keep the useful work**, then click **Save checkpoint**. The editable note captures the original goal, acceptance criteria, progress, blockers, and a proposed next step. No model call is used to create it. Review any shortened evidence before continuing.

Choose Codex or Claude and click **Prepare continuation**. This loads a Solo brief against the source agent's workspace, with file edits off. Review the prompt, add the next instruction, and press Run. The provider starts a fresh session from the saved note; it does not receive the full old conversation or automatically resume a native CLI session. This permits a handoff in either direction and survives restarting the app. Runs retain their parent run ID and the exact checkpoint text used.

A checkpoint from an isolated builder stays scoped to that builder's worktree. Continuing it does not automatically update or re-review an already combined branch. If you further edit retained branches, integrate them through Git or start a fresh isolated build. A checkpoint cannot silently be attached to a different workspace.

## Routing that learns from your ratings

Choose a task type in the brief: General, Build / code, Debugging, Review, or Writing. After a real run, select a specific agent output and mark it **Accepted** or **Needs work**. You can change or clear the rating. A second click updates the existing rating rather than creating another sample. Demo runs and unfinished outputs are excluded.

With **Learn from my ratings** enabled in Settings, routing groups feedback by task type and agent role. It uses project-specific evidence when both providers have at least two ratings there; otherwise it considers the same task type and role across projects. Until both providers have two ratings, it uses your ordinary call balance. With enough evidence, a smoothed acceptance rate adjusts the target split by at most 15 percentage points. Explicit provider choices, pauses, and 0%/100% routing preferences are respected. Usage & balance shows the counts behind this adjustment, and each agent inspector explains its routing decision.

These are subjective acceptance ratings. The app does not infer that a test passed, measure quality gains, or promise token savings. **Balance calls only** disables learned adjustments.

## Local data

Settings, ratings, checkpoints, retained worktrees, and run records live in `~/Library/Application Support/Duet/data`. Use Settings → Open local data. Run files include task text, outputs, session IDs, tool summaries, usage, and timestamps; treat exported results as project data. They do not include raw authentication responses, credentials, or reasoning streams. Files are created with owner-only permissions. History displays the 200 newest runs; aggregate usage reads all saved runs. Export creates Markdown using the native save dialog.

The renderer loads local files only, uses context isolation and sandboxing, denies navigation and new windows, and exposes a narrow validated IPC bridge. Text from models is rendered as text, not executable HTML. There is no local HTTP listener, analytics service, or automatic publishing. The initial app is for personal local use, not a multi-user service.

## Verification

```sh
npm run check
npm test
node scripts/desktop-qa.cjs   # Electron interface checks, no model calls
node scripts/features-qa.cjs  # New desktop flows with temporary Git branches, no model calls
node scripts/features-live-smoke.cjs # Real isolated build and cross-provider checkpoint test
node scripts/live-smoke.cjs   # Two real subscription calls in a temporary folder
npm run package
```

The original live smoke test verified that Codex created `expected.txt`, Claude reviewed the file through its restricted Read tool, and both returned usage. The 38 unit/integration tests cover routing, quota fallback, no writer replay, parallel research and builders, cancellation, storage, cache accounting, path checks, soft budgets, conflicting changes, moved branches, ignored-file preservation, checkpoints, and rating-based routing. Desktop QA covers the actual Electron window, prompt preview, settings, history, ratings, checkpoint editing, and applying reviewed Git changes. Screenshots and summaries are in `artifacts/`. Tests use separate data directories and do not fabricate production usage.

Built against Codex CLI 0.154.0, Claude Code 2.1.270, and Electron 44.4.1. The locally built Mac app is not notarized for public distribution.

## Further additions

1. Native provider-session continuation alongside compact checkpoints.
2. A persistent task queue with priorities and reliable provider reset telemetry when available.
3. Task templates and evaluations that measure result quality per token.
4. Reviewed worktree cleanup and re-integration after checkpoint edits.

## Official interface references

- [Codex noninteractive execution](https://learn.chatgpt.com/docs/non-interactive-mode)
- [Codex authentication](https://learn.chatgpt.com/docs/auth)
- [Claude Code programmatic execution](https://code.claude.com/docs/en/headless)
- [Claude Code authentication](https://code.claude.com/docs/en/authentication)
- [Git worktrees](https://git-scm.com/docs/git-worktree)
- [Git merge](https://git-scm.com/docs/git-merge)
- [Electron context isolation](https://www.electronjs.org/docs/latest/tutorial/context-isolation)

The app wraps these official CLIs. Subscription entitlements and rate limits remain controlled by their providers.
