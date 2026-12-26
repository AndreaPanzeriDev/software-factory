# Usage guide

This guide walks through the day-to-day use of the factory: talking to it from
your coding agent (Claude Code, Codex or OpenCode), creating and taking tasks,
answering its questions in the conversation, passing the human gates, closing
production, and recovering when something fails. Installation and configuration
are in [installation.md](installation.md).

## Talk to the factory from your agent (primary flow)

One-time setup installs the project-local MCP integration and instructions:

```sh
factory onboard --agent claude_code            # or --agent codex / --agent opencode (comma-separated list allowed)
# on an existing setup:
factory agent install --agent claude_code,codex,opencode
```

The integration starts `factory mcp` as a local stdio server when you open the
repository in that agent. In the conversation you use natural language; the
agent calls the factory tools:

- “Che task ci sono sulla board?” → `factory_list_tasks`
- “Crea un task per esportare gli ordini in CSV” → `factory_create_task` (draft);
  after you review and approve the draft → `factory_publish_task` creates the issue
  in `Backlog`
- “Prendi la issue #42 da Ready e procedi” → `factory_take_task`; the Core checks
  the mapped `Ready` column, authorizes the task, starts the run and moves the card
  to `In Progress`
- When an agent needs a decision, `factory_wait`/`factory_get_status` returns the
  question batch in `nextAction`; your agent shows the questions verbatim and sends
  your replies with `factory_answer_questions`
- At `preview` and `local_approval`, after you explicitly confirm, the agent calls
  `factory_confirm_preview` or `factory_approve_local`; the production PR is still
  merged by you on GitHub
- After the panel closes, runs persist in SQLite: next time, asking your agent to
  check or continue calls `factory_get_status`/`factory_resume_run`

There is no background daemon or Ready-column polling: if the panel process closes
the background job may stop, and the next session recovers interrupted attempts and
continues from SQLite. The steps below also document the secondary CLI/UI channels
and the underlying contracts; `factory` means the compiled CLI entry point. With
**Option A (container)** use `./software-factory/bin/factory` instead, so commands run
inside the project container. All commands run from the root of the project
repository unless stated otherwise.

## How a run moves

A work item moves through these states:

```
preflight -> building -> qa -> review -> preview -> documentation
          -> local_approval -> test_integration -> test_verification
          -> master_pr -> awaiting_master_merge -> done
```

Runs can also be `waiting_input`, `blocked`, `paused`, `cancelled` or `failed`.
Agents never change the state of a run. The Core validates every agent result,
commits, pushes and creates pull requests; it stops every time a human decision is
required.

Before the first build commit, `building` runs a **read-only analysis and clarification
phase** using the internal `factory-analysis` contract plus the vendored `grilling` and
`domain-modeling` skills. The agent looks up facts in the repository or external
documentation itself and asks you only for genuine decisions. When it (or a later
build attempt) returns `status: "needs_input"`, the run parks in `waiting_input` with
`resume_state` pointing to `building` — **it does not fail** — and its board card stays
in `In Progress`. Once you answer locally, it resumes in the same worktree with your
answers and prior context. Human gates:

Human gates:

1. **Preview** (`preview`): you make the worktree visible in the preview environment
   and confirm it.
2. **Local approval** (`local_approval`): you review the preview and the generated
   documentation, then approve locally.
3. **Production merge** (`awaiting_master_merge`): you merge the production pull
   request on GitHub. The Core observes it and only then closes the run.

## GitHub Project board

The factory uses five logical `Status` stages. By default they would be named `Backlog`,
`Ready`, `In Progress`, `Review`, `Done`, but `factory onboard` maps them to **your existing
Project columns** (stored as GitHub option IDs in `.factory/project.json`) so you can keep
your own column names:

| Default column | Factory stage | Meaning |
| --- | --- | --- |
| `Backlog` | `backlog` | Tasks you create and refine. The factory never picks them up while they stay in the mapped backlog column. |
| `Ready` | `ready` | Tasks ready to be taken. Nothing starts automatically: the agent (or you explicitly via CLI) must take one from this stage. |
| `In Progress` | `in_progress` | Set automatically when the factory starts the run; the card stays here through preview and local approval. |
| `Review` | `review` | Set automatically when the production pull request is opened for the end user. The temporary PR toward `test` does not move the card. A legacy `Pull Request` column is also recognized as this stage. |
| `Done` | `done` | Set only after the end user merges the production pull request and the Core verifies the merge. |

Onboarding lists the board's actual `Status` options and asks which existing column belongs
to each factory stage. If a stage has no column, it asks to create one, proposing the default
name above while letting you type any name. Existing columns are never renamed, reordered or
deleted, and extra columns are left untouched. Because the mapping stores option IDs, renaming
a mapped column on GitHub later keeps working; if a mapped option is deleted or recreated,
the factory stops with a clear error until `factory onboard` is rerun.

**There is no automatic pickup from the board.** Cards in the mapped `ready` column
are a pool of authorized-ready work, not a queue: nothing scans GitHub. To start one,
tell your coding agent “take issue #42 from Ready” (it calls `factory_take_task`,
which verifies the Ready column, imports the issue’s title/body/`- [ ]` acceptance
checklist, starts the run and moves the card to `in_progress`), or use the explicit
CLI override `factory work --issue 42 --authorize`. If an item lacks acceptance
criteria the tool returns a clear error in the conversation and leaves the card in
`ready`; fix the issue and ask again. `factory sync` (and `factory_get_status`) only
observe merged production PRs and answers saved through secondary channels; they
never pick tasks from Ready and post no bot comments.

### Existing Project, board or local configuration

If you already have a GitHub Project with cards or an already configured repository,
see [Existing project, existing board or existing local config](installation.md#existing-project-board-or-repository-configuration)
in the installation guide for the full procedure. Key points:

- Target the existing Project explicitly with `factory onboard --github-project <number>`;
  do not rely on title matching in `--yes` mode. `factory setup --github-project <number>`
  alone does **not** inspect or map board columns.
- `onboard` rewrites local `.factory` files (and may commit/push with default flags) — use
  `--no-commit --skip-verify-run` and review diffs.
- During onboarding, existing columns are preserved untouched. You are asked which column
  corresponds to each factory stage (`backlog`, `ready`, `in_progress`, `review`, `done`);
  missing stages are created with the default names (`Backlog`, `Ready`, `In Progress`,
  `Review`, `Done`), editable at the prompt. The mapping is saved as GitHub option IDs in
  `.factory/project.json`, so any existing column name works and later renames keep working.
- There is no worker loop to stop during migration: cards only start when you explicitly
  ask the agent to take one (or run `factory work --issue <n> --authorize`). Merely
  mapping a column to `ready` never starts anything.
- `factory_take_task`/`factory work --issue <n> --authorize` accept an issue only when
  its board item is in the mapped `ready` column; move it there first if it is in
  another stage.

## Prepare work

The primary way is the conversation with your agent (`factory_create_task` /
`factory_publish_task` / `factory_answer_questions`, described above). The CLI
options below remain available for scripts and manual operation.

### Option A — existing GitHub issue with an acceptance checklist

Create the issue on GitHub with the acceptance criteria as checkboxes:

```markdown
## Acceptance criteria

- [ ] The orders page offers a CSV download
- [ ] The downloaded file has a header row
```

Then start from the issue:

```sh
factory work --issue 42 --authorize
```

Without `--title`, `--body` or `--accept`, the Core reads the issue title, body and
checklist from GitHub. `--authorize` is the explicit human decision that makes the
item Ready for a run. Without it, preflight fails with `preflight_failed` and a
`ready_authorized` check in the details.

For offline use, or for an issue you have not published yet, pass the content
explicitly; explicit flags override the GitHub issue:

```sh
factory work --issue 42 --title "Add CSV export" --accept "The orders page offers a CSV download" --authorize
```

An issue without either a checklist or `--accept` fails with
`work_item_criteria_missing`.

### Option B — intake from a request

```sh
factory intake draft --request "Users need to export orders as CSV" --title "CSV export"
```

This creates a local **draft** work item; it does not create a GitHub issue. If the
drafting role returns `outcome: "needs_input"`, its `open_questions` are also saved as
an open question batch on your PC: answer with `factory questions` and
`factory answer --request <batch-id>` (printed in the batch output), then run
`factory intake draft --work-item <work-item-id>` to continue the same draft with
those answers. When you agree with the draft, approve it:

```sh
factory intake approve --work-item <work-item-id>
# optional: place it in a different mapped stage, e.g. --backlog-status backlog
```

The issue is created on GitHub and placed in the column mapped to the `backlog` stage.
When you are ready to have the factory work on it, move its card to the column mapped to
`ready` and ask your agent to take it, or use the CLI:

```sh
factory ready --work-item <work-item-id>
# or, after the local work item exists:
factory ready --issue 42
```

`factory ready` authorizes the item locally and moves its card to the mapped `ready`
column; it does not start a run by itself. To start a run directly from the CLI, use
`factory work --issue 42 --authorize`. From the agent conversation, `factory_take_task`
does both explicitly.

### Option C — plan a larger change into tickets

```sh
factory plan draft --request "Add CSV export for orders" --source-work-item <id>
factory plan approve --plan <plan-id>
factory plan publish --plan <plan-id>
```

`publish` creates one GitHub issue per ticket in dependency order, in the column mapped
to `backlog`. It never authorizes ready; move the tickets you want to run to the column
mapped to `ready` (or run `factory ready` for them).

### Option D — research documentation

```sh
factory research --question "How should CSV fields with commas be quoted?"
```

Every instruction in the result must cite a recorded source. The research record is
stored locally.

## Start and continue a run

```sh
factory work --issue 42 --authorize      # starts the run
factory work --run <run-id>              # continues it after any stop
```

`factory work` prints a JSON summary. Important fields:

- `routes`: the role, profile, provider and model chosen for this run;
- `steps`: the lanes completed in this invocation;
- `next`: the next human action, with the exact command when relevant;
- `failure`: on failure, its `code`, `message` and details.

Exit codes: `1` when the run stopped as `failed`; `0` for human gates, waiting states
and completed runs. Check both the exit code and the JSON `state`.

A single `work` call drives build, QA, security review, review, preview and
documentation until it needs you. Depending on the preview configuration it usually
stops at `preview` or `local_approval`.

### Typed errors and retries

Retryable failures such as `provider_rate_limited` are retried within
`execution.max_attempts_per_role` with bounded backoff. A non-retryable failure fails
immediately. When the budget is exhausted the run stops in `failed` with the last
error in `failure`.

If `work` exits `1`, fix the reported problem and run `factory work --run <run-id>`
again; the state machine preserves the state, worktree and history.

When `work` stops in `waiting_input` for questions, it exits with code `0` (like other
human gates and waiting states); `next` and `detail` tell you where to answer.

## Clarification questions on your PC

Questions are **local-first**: you answer on your PC, not on GitHub. A question batch
contains one or more items (`q1`, `q2`, …), each with question text, optional context,
an optional recommended answer and optional short choices.

### How resume works

1. The agent returns `status: "needs_input"` with a `questions` array (facts are the
   agent's job to look up; only decisions belong to you).
2. The Core stores the batch in SQLite (`input_requests`) and puts the run in
   `waiting_input`. The board card stays `In Progress`.
3. You submit answers. The batch is closed atomically once (`open` → `submitted`); a
   duplicate submission is rejected instead of starting a second agent.
4. The resuming agent (the MCP `factory_answer_questions` tool, your open
   `--interactive` command, or `factory answer --run`) marks the batch `resumed`, moves
   the run back to its `resume_state` and starts a new agent attempt **in the same
   worktree** with the full Q&A history (`task.inputs.clarifications` and prompt
   section) plus the existing uncommitted files. Only the Core commits. Analysis asks
   the next frontier round or finishes with a brief for `build`; `build` questions
   resume `build` directly without re-running completed analysis.
5. By default the clarification round limit is 12 (`execution.max_question_rounds` in
   `.factory/project.json`); reaching it stops the pass with a clear detail message
   instead of cycling forever.

### Channel A — coding-agent conversation (primary inbox)

Install the MCP integration with `factory agent install --agent claude_code,codex,opencode`
(or `--agent` during `factory onboard`). The agent receives open batches in the
`nextAction`/job result of `factory_wait`/`factory_get_status` after starting or
resuming a run or draft. Show the questions, context, choices and recommended answer
to the user; submit their exact answers with `factory_answer_questions`; the tool
stores the batch and resumes the run or continues the same intake draft.

### Channel B — Factory UI on your PC (optional inbox)

```sh
factory ui serve --port 4317
# open http://127.0.0.1:4317/ in your browser
```

- Every page served by the UI includes the Core-owned `<factory-questions-panel>`
  component (served from `/ui/core/questions.js` and injected automatically even if
  an AI-generated theme forgot it). You can run `factory ui serve` **even before
  `factory ui generate`**: a minimal built-in page with the questions inbox is served.
- The panel lists open batches with recommended answers and choices, gives each
  question an input box, checks for empty answers and sends them to
  `POST /api/runs/{id}/actions/answer`.
- There is **no background worker loop**. Submitting answers in the browser stores the
  batch as submitted; the next `factory_get_status` reports `resume_run` /
  `factory_resume_run` (or run `factory sync` for a CLI resume).
- The HTTP server holds **no permanent `core.lock`**, so terminal commands and agent
  jobs can run alongside it.
- `--read-only` disables the answer endpoint: the panel is shown read-only
  (`canAnswer: false` in `GET /api/questions`).

### Channel C — terminal commands (secondary)

```sh
factory questions                       # JSON inbox of open batches on this project (--all for all projects)
factory answer --run <run-id>           # prompts for each question, saves and resumes the run now
# non-interactive: one answer per question, positional or explicit questionId=value
factory answer --run <run-id> --answer q1="Semicolon" --answer q2="Yes"
# save answers without running them in this command; resume with sync/agent later:
factory answer --run <run-id> --answer q1="Semicolon" --save-only
```

For an **intake** batch (no run yet), use `factory answer --request <batch-id>`; its
JSON `next` prints the exact `factory intake draft --work-item <id>` command that
continues the draft with all previous answers.

### Channel D — inline terminal prompt (`--interactive`)

When you launch or continue a run yourself in an interactive terminal, add
`--interactive`:

```sh
factory work --issue 42 --authorize --interactive
factory work --run <run-id> --interactive
```

The command stays open. Whenever the analysis or build asks a question, it prints the
question, context, recommended answer and options right in your terminal, reads your
answer and immediately continues the run in the same invocation. If you press Ctrl+C
or close stdin, nothing is lost: the batch stays open on your PC and can still be
answered in the UI or with `factory answer`.

### Optional GitHub mirror (off by default)

By default **no question comments are posted to GitHub** and the board card simply
stays `In Progress`. To also post an informational comment on the issue, add this to
`.factory/project.json`:

```json
{
  "questions": { "github_mirror": true }
}
```

The comment tells the reader to answer locally (UI or `factory answer --run …`) and
is idempotent per question batch. Answers still travel through the local channels.

## Human gate 1 — preview

When the run stops at `preview`, start or point your existing local environment at the
feature worktree (the command output or `next` names the run; the worktree is under
`.factory/worktrees/<run-id>` in the project repository, or under the configured
worktree root). Verify that the preview URL serves the change, then confirm:

```sh
factory work --run <run-id> --confirm-preview
```

- With `preview.reuse_running: true` (default), the factory does not touch an
  environment that is already healthy. It asks you to point it at the worktree and
  confirm.
- If you set `preview.start_if_needed: true` and the factory starts the preview
  process itself, an owned, healthy preview is confirmed automatically.
- `--confirm-preview` also works at `local_approval`, in case the run HEAD moved after
  the last confirmation (for example on an older run).

After confirmation the run enters documentation: the user role observes the preview
in the browser and writes the user manual with screenshots, the technical role writes
the technical manual and `.factory/feature-map.json`, and the documentation reviewer
checks coverage, traceability, agreement with the code and screenshot safety. The
Core commits the documentation and returns the run to `local_approval`.

A failed documentation round is discarded automatically; fix the cause and run `work`
again. A worktree that was already dirty before the documentation lane started is
never cleaned.

## Human gate 2 — local approval

Review what the run produced:

- the preview at the preview URL;
- the user manual under `docs/user/` and the screenshots under `docs/assets/`;
- the technical manual under `docs/technical/` and `.factory/feature-map.json`;
- evidence and findings stored in the factory database (`factory status`, `factory stats`, or `GET /api/runs/<id>` via the Core API).

When satisfied:

```sh
factory approve-local --run <run-id> --actor your-name
```

This records a local human approval and moves the run to `test_integration`. The
approval is tied to the exact run HEAD and a ready preview at that HEAD.

If you want to stop instead, use `factory pause --run <run-id>`,
`factory resume --run <run-id>`, or `factory stop --run <run-id>`. These preserve
history and state.

## Test integration and production pull request

Continue the run:

```sh
factory work --run <run-id>
```

With `test_integration.mode: "pull_request"` (default) the Core:

1. opens a pull request toward the test branch (ready when `auto_merge` is on, draft
   when a human must merge it);
2. merges it automatically when `auto_merge` is true, or stops and waits for a human
   merge when false; after a human merge, `factory work --run <run-id>` picks it up;
3. fetches the test branch, verifies the merge commit is reachable from it, and runs
   the configured verification commands on a detached worktree of the merge commit;
4. opens the production pull request from the feature branch after verifying the
   merge preview against the current production branch and requiring the approved
   documentation review evidence at the HEAD.

With `mode: "direct_merge"` the Core merges locally into `test`, pushes and verifies.
The test branch is always reached before any production pull request.

When the production pull request is ready, `work` stops at `awaiting_master_merge`,
prints the PR URL in `next`, and moves the board card to the column mapped to `review`
(default `Review`; a legacy `Pull Request` column also works when no mapping exists).

### Human gate 3 — merge production

Review and merge the pull request **on GitHub**. The Core never merges production.
Then observe the merge and close the run:

```sh
factory work --run <run-id>
```

The Core confirms the pull request is merged, fetches the production branch, verifies
the merge commit is reachable from `origin/<production>`, records the approval and
moves the run and board card to `done` / the column mapped to `done` (default `Done`).
If someone else pushed to production, the fetch and ancestry check still apply.

## Sync pass (no scheduler, no daemon)

`factory sync` only reconciles already-authorized work:

```sh
factory sync
```

It observes runs at `awaiting_master_merge`: when a human merged the production pull
request, it verifies the merge on the production branch and moves the card to the
mapped `done` column. It also resumes runs whose answers were saved through a
secondary channel (`--save-only` or the UI). It **never scans Ready**, never starts a
task and posts no comments; `--every 60` repeats passes with a pause. The MCP
control plane does the same reconciliation automatically on `factory_get_status` and
via `factory_resume_run`; there is no system daemon.

If a crash, closed terminal, closed agent panel or container restart interrupted a
pass, nothing needs manual database repair: the next command or MCP job that acquires
`core.lock` marks leftover `running` or `queued` attempts as `failed`
(`interrupted_process_exit`) and clears the run's active attempt before continuing.
An attempt that could not start is discarded instead of leaving a queued row behind.
Retry `factory work --run <run-id>`, `factory_resume_run` or use `factory sync`.

## Recovering remote operations

Every mutation on GitHub (issue, comment, pull request, merge, push) is recorded in
`remote_operations` and is not retried silently. Inspect operations:

```sh
factory remote-ops list
factory remote-ops list --run <run-id>
```

If a run failed or was interrupted during a GitHub operation and the operation is
`unknown`, `in_flight` or `failed`, first reconcile it against GitHub:

```sh
factory remote-ops reconcile --run <run-id>
factory remote-ops reconcile --key <idempotency-key>
```

Reconcile looks for the hidden `factory-op:<key>` marker. If GitHub confirms the
operation, the record is marked `confirmed` with its remote reference. If not found,
it stays `unknown`; nothing is confirmed by guesswork.

A known-`failed` operation with no remote effect can be explicitly discarded so the
next `work` can plan it again:

```sh
factory remote-ops retry --key <idempotency-key>
```

Only `failed` operations may be retried explicitly. `unknown` and `in_flight`
operations must be reconciled first. Then run `factory work --run <run-id>` to
continue.

## Documentation bootstrap

For a project that has no documentation yet, or to align both manuals with the code,
run on a dedicated branch:

```sh
factory docs bootstrap --url http://127.0.0.1:3000
```

The documentation roles are routed through your configured provider profiles like
every other role. This creates or aligns documentation and opens a **draft** pull
request to the production branch; it never merges it. Review the draft pull request
yourself.

## Optional dashboard (`/factory-ui`)

Generate or refine a static personal dashboard under `.factory/ui` (git-ignored):

```sh
factory ui generate --theme "wh40k" --title "My Factory"
```

`ui generate` runs the routed `ui` role with the internal `/factory-ui` skill. The
dashboard may only call the Core API on localhost; the theme changes presentation, not
data, endpoints or state. The generated files are validated before accepted.

```sh
factory ui validate
factory ui serve --port 4317
```

Open `http://127.0.0.1:4317/` in your browser. Even if `.factory/ui` has not been
generated, `ui serve` serves a built-in page with the Core `<factory-questions-panel>`.
When a generated theme exists, the panel is injected into its HTML if the theme did
not already include the tag, so the inbox cannot disappear because of a theme.

The UI server has no built-in worker loop: submitting an answer stores it as submitted
and the next status/resume call (agent `factory_resume_run`, `factory sync`, or CLI)
continues the run. Pass `--read-only` to disable run actions. The HTTP server does
not hold `core.lock` for its lifetime. The dashboard is optional and per-user and is
never committed. The API is loopback-only and exposes:

- `GET /api/health`, `/api/projects`, `/api/runs`, `/api/runs/{id}`, `/api/stats`;
- `GET /api/questions` — open question batches and `canAnswer` (`true` unless read-only);
- `POST /api/runs/{id}/actions/approve-local` with `{"actorId":"..."}`, `/pause`, `/resume`;
- `POST /api/runs/{id}/actions/answer` with `{"requestId":"...","answers":[{"questionId":"...","answer":"..."}]}` (`400` on invalid/empty answers, `409` if the batch is no longer open, `501` in read-only mode).

### What the dashboard looks like

This is a real dashboard generated by `factory ui generate` with the
`Warhammer 40,000 gothic` theme and served by `factory ui serve`, populated with a
disposable demo project (`example-org/portal`) and synthetic run data:

![Dashboard overview: pending approval banner, statistics cards, attempts by role and project summary](../assets/dashboard-overview.png)

Scrolling down, the dashboard lists runs and exposes the human actions. Local
approval requires typing the human actor id and clicking the button yourself; the
dashboard never approves automatically:

![Run roster and action controls; the local approval button stays disabled until a human actor id is entered](../assets/dashboard-actions.png)

The theme is presentation only. In a real project the names, runs, evidence and
findings come from your own factory database through the Core API.

## Monitoring and maintenance

```sh
factory status                  # runs of the current project
factory status --all            # runs of every registered project
factory projects                # registered projects and run counts
factory stats                   # attempts, findings, approvals, evidence, usage
factory stats --all
factory providers               # role -> profile -> provider -> model routing
factory doctor                  # configuration, database and documentation health
```

`factory prune` removes feature worktrees and role scratch directories of terminal
runs (`done`, `cancelled`, `failed`):

```sh
factory prune
factory prune --run <run-id>    # refuses a non-terminal run
```

Active runs and worktrees of other projects are never touched. A terminal run keeps
its branch on GitHub; prune only cleans local worktrees and scratch directories.

To remove the local Software Factory installation from a project entirely (container
and image, `software-factory/` state with saved credentials/logins/DB, local `.factory`
files/worktrees and the host database registration), run from the project root:

```sh
bash /path/to/software-factory/scripts/uninstall-factory.sh --dry-run
bash /path/to/software-factory/scripts/uninstall-factory.sh
```

Add `--yes` for non-interactive removal, `--force` to allow a running container or dirty
worktrees, and `--clean-repo` to stage removal of `.factory/project.json` and the factory
lines from `.gitignore` (never commits/pushes). `--keep-state`, `--keep-container`,
`--keep-db` and `--keep-local` preserve individual pieces. GitHub is never modified.
See [Uninstall Software Factory from a project](installation.md#uninstall-factory) for
details. This is not the same as `factory prune`.

## Troubleshooting

- **Run stopped at `failed`**: read `failure.code`, `failure.message` and `details`.
  `work` exits `1`; `remote-ops` helps with GitHub mutations; retry `work --run`.
- **`attempt_already_active`**: a previous process was interrupted while an attempt was
  running. The next command taking `core.lock` recovers the stale attempt automatically;
  retry `work --run <run-id>` instead of fixing review findings.
- **`provider_rate_limited`**: wait for the provider quota to return. Retries within
  the budget are automatic; the provider may report `retryAfterMs`.
- **`provider_output_invalid` / slowed OpenCode lane**: the OpenCode adapter reads
  the last complete attempt JSON across text parts and stops the CLI after its
  terminal step, while role prompts ask agents to stop servers and browsers they
  start. Rebuild the CLI to apply the fix; if a lane still fails, inspect the agent
  output and retry.
- **`provider_capability_missing`**: the chosen model lacks a role capability. For
  example `docs_user` needs `browser`, `docs_research` needs `web_search` or
  `web_fetch`. Pick a capable profile; for OpenCode declare capabilities honestly in
  `options.capabilities`.
- **`provider_profile_not_found` / `provider_independence_violation`**: fix
  `.factory/local.json` profiles or role assignments in `.factory/project.json`.
- **`preview_not_ready`**: make the preview URL healthy and confirm with
  `work --run <run-id> --confirm-preview`; at `local_approval` the same flag
  reconfirms the current HEAD.
- **`gh_command_failed` / `remote_fetch_failed`**: check `gh auth status` and network;
  both `gh` and `git fetch` time out after 120 seconds. Then reconcile with
  `remote-ops`.
- **`test_merge_unverified` / `master_merge_unverified`**: the merge commit is not
  reachable from the fetched remote branch. Confirm the merge on GitHub and retry;
  use `remote-ops reconcile` if the operation outcome is uncertain.
- **`remote_operation_unknown` / `remote_operation_conflict`**: run
  `factory remote-ops list --run <run-id>` and `reconcile` before retrying; never
  repeat an unknown mutation blindly.
- **`work_item_criteria_missing`**: add `- [ ] ...` items to the issue body or pass
  `--accept` flags; check headers and checklist syntax.
- **Run stopped in `review`**: inspect the reason/findings in the JSON `detail` and `next`.
  A `changes_requested` review with `blocker` or `should_fix` build/qa findings is routed
  back to `building`/`qa` automatically; only human decisions, unassessed prior findings
  or an `unverified` conclusion remain in `review`. Re-running `work --run` without fixing
  the reported findings only re-reviews the same HEAD.
- **`dashboard_invalid`**: the generated dashboard referenced the network, used inline
  handlers or `eval`, had an unsupported file or called an endpoint outside the Core
  API. Fix the files or regenerate with `ui generate`.
- **`schemas_not_found`**: rebuild the CLI from the current checkout
  (`npx --yes pnpm@12.30.1 build`) and run the compiled `dist/cli/main.js`; the CLI
  resolves schemas from its package directory.

## Limits to keep in mind

- **Personal, single-user, local.** There is no authentication or multi-user role
  system; approval actors are CLI arguments by design. The Core API and UI bind to
  loopback only.
- **Provider trust boundary.** With CLI adapters (`opencode`, `codex`, `claude_code`)
  the local agent binary has the tools its own configuration permits. The Core
  enforces transitions, commits, paths, outputs and gates, but does not sandbox every
  read. The HTTP (`openrouter`) adapter is the fully Core-enforced path; OpenCode
  profiles can point to a restricted custom agent with `options.agent` and declare
  honest capabilities. See the README section “Providers and routing”.
- **Keychain credentials are not read yet.** Use environment-variable credentials
  (`type: "env"`).
- **No system daemon and no board scheduler.** The MCP process runs background jobs
  only while your coding-agent session is open; closing it may stop a run mid-lane,
  and the next session recovers from SQLite. `factory sync`/UI have no worker loop and
  nothing scans Ready automatically.
- **Disposable test repositories.** Treat this as a personal preview of the factory,
  not a production release system.
