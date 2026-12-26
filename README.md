# Software Factory

Personal, provider-independent software factory with a deterministic TypeScript core, versioned skills, GitHub-backed work items and mandatory human release gates.

The current milestone is **M5 — release, recovery and hardening**. It is intended for disposable test repositories, not for production use.

- **[End-user guide](docs/user/usage.md)** — how to drive the factory conversationally from Claude Code, Codex or OpenCode, answer its questions, pass the human gates, recover remote operations and use the optional dashboard.
- **[Installation guide](docs/user/installation.md)** — guided container setup (Docker/Podman), prerequisites, manual build, project setup and provider profiles.
- The rest of this file is the technical overview and reference.

## Installation: two alternative paths

There are two ways to install the factory; **choose one** (their prerequisites do not overlap):

### Option A — container installation (Linux, Docker or Podman)

Runs a guided script that builds a complete environment inside a container from your **local checkout**. On the host you only need `bash`, `git`, and Docker or Podman running — **Node 24, pnpm, `gh`, agent CLIs and Chromium are installed inside the image, not on your machine**. Run from inside the target project repository:

```sh
bash /path/to/software-factory/scripts/setup-container.sh
```

The wizard asks for engine (`docker`/`podman`) and provider (`opencode`, `claude_code`, `codex` or OpenAI-compatible API via `openrouter`), creates a gitignored `software-factory/` state directory, imports available host `gh`/provider authentication into the container `HOME` (`software-factory/home/`) by default (`--use-host-auth` / `--no-host-auth` available; interactive fallback inside the container), and runs `factory onboard`. Host commands run through `./software-factory/bin/factory <command>`. See [Option A in the installation guide](docs/user/installation.md#option-a-container-installation-docker-or-podman-linux) for details.

### Option B — native host installation (from zero)

To build and run the factory directly on your OS (no containers), you need these **host** prerequisites:

- Node.js 24 or newer (verified active with `node --version` and `which node`)
- pnpm 12.30.1 (available through Corepack or `npx pnpm@12.30.1`)
- Git with push access and configured `user.name`/`user.email`
- `gh` logged in with repository write access and `project` scope (`gh auth refresh -s project` if missing)
- An agent provider (`opencode`, Claude Code, Codex or an OpenRouter/OpenAI-compatible API)

See [Option B in the installation guide](docs/user/installation.md#option-b-native-installation-from-zero-on-your-host) for the full steps.

To remove a local installation from a project (managed container/image, project-local `software-factory/` state, `.factory` local data and host DB registration), run `bash /path/to/software-factory/scripts/uninstall-factory.sh` from the project root. `--dry-run` previews, `--yes` runs non-interactively, `--clean-repo` also stages removal of tracked `.factory/project.json` and exact factory `.gitignore` lines; GitHub is never touched. See [Uninstall Software Factory from a project](docs/user/installation.md#uninstall-factory). `factory prune` is only worktree/scratch cleanup, not uninstall.

## Install and verify (Option B only: native host)

In Option A the container image already runs this build during `podman build` / `docker build`. For Option B run on the host with Node 24 active:

```sh
npx pnpm@12.30.1 install --frozen-lockfile
npx pnpm@12.30.1 build
npx pnpm@12.30.1 typecheck
npx pnpm@12.30.1 test
```

Tests run offline and create isolated temporary repositories and factory homes. They never require credentials and never use the repository from which they are invoked as a writable test target.

## Foundation

- Strict TypeScript configuration and reproducible build.
- `FACTORY_HOME` support for isolated local state.
- Structured logging with recursive secret redaction.
- Stable, coded `FactoryError` failures, including unknown remote outcomes.
- Disposable Git repository and bare-remote harness for offline tests.
- Canonical draft-07 JSON Schemas for task envelopes, attempt results, evidence, findings, approvals, remote operations and project configuration.
- TypeScript types generated from the schemas, with an up-to-date check.
- Layered project configuration with validated local overrides, business rules, secret detection and deterministic SHA-256 hashing.
- SQLite persistence with WAL, foreign keys, explicit migrations and transactional run/event writes.
- Run, attempt, approval, evidence, finding and remote-operation repositories.
- A formal workflow state machine with guarded transitions, nested-control protection, resumable waiting states and HEAD invalidation.
- Idempotent remote operations that require reconciliation after an unknown outcome.
- Provider-neutral agent execution with model discovery, health checks and role/tool capability gates.
- A persistent agent runner with validated results, attempt history, timeout, cancellation and redacted events.
- Deterministic stub providers for offline build, QA, review and documentation scenarios, with no GitHub writer.
- Local Git worktree, diff, commit, push and test-integration services using explicit paths and protected-branch guards.
- In-memory GitHub reader/writer for issues, comments, pull requests and project status, with idempotency and lost-response reconciliation.
- Disposable bare-remote tests covering feature pushes, test merges, master protection and unknown remote outcomes.
- Provider-neutral preview contracts with a manual adapter that reuses existing environments and never owns external processes.
- Preview healthchecks, commit-bound evidence and idempotent preparation/confirmation.
- Human local approval and rejection with ready-preview enforcement and transactional state changes.
- Test integration through pull request or direct merge, with remote merge confirmation and idempotent remote operations.
- Isolated verification commands with persisted logs and no empty-command bypass.
- Documentation-gated master PR creation and completion only after a human merge is verified on the production branch.
- Commander-based CLI for initialization, diagnostics, run/status, local approval, pause, resume and stop.
- Cross-process preview evidence and resumable runs, with exclusive Core locking and stale-lock recovery.
- An executable `factory` entry point built to `dist/cli/main.js`.
- Real OpenCode provider with JSON-event parsing, usage reporting, timeout, cancellation and schema validation.
- Vendored external skills with explicit source paths, licenses, pinned commits and per-file SHA-256 checksums.
- Read-only upstream/local/three-way update reporting through `check:skills`.
- Explicit live-smoke gates for real providers and GitHub; unavailable integrations report `skipped`, never success.

## Live smoke tests

The default test suite is offline. The real OpenCode smoke requires explicit opt-in and creates only a disposable local repository:

```sh
FACTORY_TEST_LIVE_PROVIDER=1 npx pnpm@12.30.1 smoke:live
```

`FACTORY_TEST_MODEL` can override the model. GitHub smoke readiness additionally requires `gh` and `FACTORY_TEST_REPOSITORY=owner/disposable-repo` plus `FACTORY_TEST_LIVE_GITHUB=1`. It is reported as skipped until those prerequisites are available; no external repository is created automatically.

Both checks report a structured result instead of crashing: a live failure carries a stable code (`provider_rate_limited` is retryable, with the retry delay reported by the provider), and the command exits non-zero when a check fails.

## CLI

After building, invoke `node dist/cli/main.js <command>` (or the installed `factory` binary). Onboard with `--agent` once, then use the factory through your coding agent's tools; the CLI remains for setup, diagnostics, scripting and recovery:

```text
doctor
onboard [--yes] [--provider <opencode|claude_code|codex|openrouter>] [--agent <claude_code,codex,opencode>] [--model <model>] [--github-project <number>] [--status-backlog <column>] [--status-ready <column>] [--status-in-progress <column>] [--status-review <column>] [--status-done <column>] [--verify <command>...] [--dry-run]
agent install --agent <claude_code,codex,opencode>
mcp                                     # local stdio MCP server used by the agent clients
init --id <id> --name <name> --repository <owner/name> --github-project <number>
setup --id <id> --name <name> --repository <owner/name> --github-project <number> [--agent <clients>] [--verify <command>...]
setup --show
providers [--check]
projects
stats [--all]
status [--all]
start
intake draft --request <text> [--title <title>] [--work-item <id>]
intake approve --work-item <id> [--label <label...>] [--backlog-status <status>]
plan draft --request <text> [--source-work-item <id>]
plan approve --plan <id>
plan publish --plan <id> [--backlog-status <status>]
research --question <question> [--work-item <id>]
ready --work-item <id> | --issue <number>
work --issue <number> [--title <title>] [--body <body>] [--accept <criterion>...] [--authorize] [--interactive]
work --run <run-id> [--confirm-preview] [--interactive] [--actor <actor-id>] [--max-steps <number>]
questions [--all]
answer (--run <run-id> | --request <id>) [--answer <questionId=value>...] [--actor <id>] [--save-only]
sync [--every <seconds>]              # reconcile submitted answers and merged production PRs only
remote-ops list [--run <run-id>]
remote-ops reconcile [--run <run-id>] [--key <idempotencyKey>]
remote-ops retry --key <idempotencyKey>
run --issue <number> [--preview-ready]        # deprecated M1 stub, use work
approve-local --run <run-id> [--actor <actor-id>]
pause --run <run-id>
resume --run <run-id>
stop --run <run-id>
prune [--run <run-id>]
docs bootstrap [--url <preview-url>] [--max-rounds <number>]
ui generate --theme <theme> [--title <title>] [--root <dir>]
ui validate [--root <dir>]
ui serve [--root <dir>] [--port <number>] [--read-only]
sentry connect [--organization <slug>] [--project <slug>] [--token-env <name>]
sentry issues [--limit <number>] [--query <sentry-query>]
```

`start` initializes the local Core and migrations; `sync` only reconciles answers submitted through secondary channels and observes production PRs merged by a human — it never picks tasks from Ready (there is no daemon and no scheduler queue). `mcp` serves the agent tools over stdio; `factory agent install` wires it into the selected coding agents. The `run` command is the deprecated M1 stub with deterministic stub skills; `work` is the CLI path that drives a real run directly.

The factory uses five logical board stages — `backlog`, `ready`, `in_progress`, `review`, `done` — whose default column names are `Backlog`, `Ready`, `In Progress`, `Review`, `Done`. Onboarding adapts to the user's existing GitHub Project: it asks which existing `Status` column maps to each stage, never renames/deletes/reorders existing options, and asks to create any missing column with the default name (editable by the user). The mapping is stored in `.factory/project.json` as `project.github_project.status_columns` with GitHub **option IDs**, so later column renames keep working. `--yes` uses explicit `--status-*` flags when given, otherwise matches canonical/legacy names and creates missing defaults. `Ready` is the staging column from which the user's coding agent can explicitly take a task (`factory_take_task` from the conversation, or `factory work --issue <n> --authorize` from the CLI). Nothing starts automatically when a card enters `Ready`; a card moves to `in_progress` when the run starts, `review` when the production PR is opened, and `done` only after the verified production merge. The temporary test-branch PR does not move the card. For an already existing Project or repository setup, see [Existing project, existing board or existing local configuration](docs/user/installation.md#existing-project-board-or-repository-configuration): pass `--github-project <n>` to `onboard` (`setup` alone does not inspect or map board columns).

## Agent-first workflow (MCP)

The primary day-to-day interface is the coding agent the user already runs in the repository (Claude Code, Codex or OpenCode). Setup installs a project-local MCP configuration and instructions:

```sh
factory agent install --agent claude_code,codex,opencode
# or during onboarding:
factory onboard --github-project 12 --agent claude_code
```

The `factory mcp` process is a local stdio server started by the agent. It exposes `factory_list_tasks`, `factory_get_status`, `factory_wait`, `factory_list_questions`, `factory_create_task`, `factory_publish_task`, `factory_take_task`, `factory_answer_questions`, `factory_confirm_preview`, `factory_approve_local` and `factory_resume_run`. Long lanes run as in-process background jobs; `factory_wait` long-polls until the next question, gate, failure or completion. There is no daemon: if the user closes the coding agent the process may die, while run state remains in SQLite and `factory_resume_run`/`factory_get_status` recover on the next session.

- **Taking work is explicit.** The user says “take issue #42 from Ready”; the agent calls `factory_take_task`. The Core checks the mapped Ready column, records the authorization, starts the run and moves the card to In Progress. No Ready-column scan exists.
- **Questions go to the conversation.** Analysis/build/intake question batches are returned in `nextAction`/`job.result` and shown by the user's agent verbatim; `factory_answer_questions` stores the user's answers and resumes the same run/draft.
- **Gates are explicit tools.** `factory_confirm_preview` and `factory_approve_local` are exposed after the user confirms in chat; the production pull request is still merged manually on GitHub.
- **No bot-comment noise.** Card statuses mirror the run; the agent receives errors and next actions directly. `questions.github_mirror` remains opt-in.

CLI commands and the optional web UI remain available for administration, scripting and recovery, but are no longer required for daily interaction.

The default personal state directory is `~/.factory` (`%APPDATA%/Factory` on Windows). Tests always override it with an isolated temporary directory.

## Running real work (M5)

`factory work` is the command that connects the pieces: it resolves the work item, builds the services from the project configuration, routes every role through the provider profiles and drives the run on the deterministic lanes.

```sh
factory work --issue 42 --authorize
factory work --issue 42 --title "Add CSV export" --accept "The orders page offers a CSV download"   # explicit override, no GitHub read
factory work --run run-42-…            # continue after a gate
```

- `--issue` without complete explicit flags reads the issue from GitHub: title, body and the `- [ ] ...` acceptance checklist are the source of truth. Explicit `--title`/`--body`/`--accept` override it for offline or unpublished work; without criteria it fails with `work_item_criteria_missing`. `--authorize` is the explicit human decision that makes the work item Ready; without it the preflight fails.
- `--run` continues a specific run and tells you the next human action in `next`.
- **Pre-build analysis:** before code is committed, `building` runs `factory-analysis` (using the vendored `mattpocock:grilling` and `mattpocock:domain-modeling` skills plus repository/research tools). Facts are looked up by the agent; open human decisions are returned as structured `questions` with `status: "needs_input"`. The run then enters `waiting_input` with `resumeState: "building"` instead of failing, and its board card stays in `In Progress`. The same `needs_input` channel works later inside `build` too.
- `factory work --interactive` asks the returned questions directly in the current terminal and continues in the same command after the answers.
- `--confirm-preview` is the human decision that the environment now serves the worktree; the Core records the evidence and moves on. It is also accepted at `local_approval` to reconfirm the preview for the current HEAD; a documentation-only commit carries an existing preview confirmation forward because it does not change what was previewed.
- `approve-local` stays a separate human command: `work` never approves on your behalf.
- Hosted merges happen on GitHub, so the Core fetches the branch before acting on a merge it did not create: the test branch before confirming the test merge and before test verification, the production branch before the merge preview and before checking that a human merge is reachable. A merge it cannot see after fetching is refused (`test_merge_unverified`, `master_merge_unverified`), and an unreachable remote fails with retryable `remote_fetch_failed`; `git fetch` and `gh` calls time out after 120 seconds so a dead network fails instead of hanging the run.
- A pull request toward the test branch is created ready when `test_integration.auto_merge` is on, and a draft pull request is marked ready before an automatic merge, because GitHub refuses to merge a draft.
- When the production pull request is merged by a human, `work` observes it — the pull request is confirmed merged, production is fetched and the merge commit must be reachable from it — and only then records the approval and closes the run. It never merges.
- Providers come from the profiles in `.factory/local.json` and the role assignments in `.factory/project.json`; independence and capability gates are enforced, and a missing profile fails with `provider_profile_not_found`.
- Retryable failures (for example `provider_rate_limited`) are retried within `execution.max_attempts_per_role` with a bounded backoff; a non-retryable failure fails immediately, and an exhausted budget reports the last failure.
- An interrupted Core process (crash, closed terminal, closed agent panel or restarted container) leaves no permanent block: when the next command or MCP job takes `core.lock`, attempts still `running` or `queued` are marked `failed` (`interrupted_process_exit`) and `runs.active_attempt_id` is cleared, so `work --run`, `factory_resume_run` from the agent, or the next sync pass resumes. An attempt whose start is refused is discarded instead of leaving a queued row.
- The production documentation gate uses the approved review evidence recorded by the documentation lane at the run HEAD (`evidence-docs-review-<run>-<head>`), falling back to the file-presence gate only when no review evidence exists.
- The output carries `routes` (role, profile, provider, model), `steps`, `next` and, on failure, `failure` with its code and details. The exit code is `1` when the run stops as `failed` and `0` for human gates and waiting states, so a script can tell a failure from a pause.

## Remote-operation recovery

Every mutation on GitHub is recorded in `remote_operations` and is never retried silently. `factory remote-ops` gives the operator the missing recovery path:

- `list [--run <id>]` shows each operation with its state, remote reference and last error;
- `reconcile [--run <id>] [--key <key>]` searches GitHub for the hidden `factory-op:<key>` marker of each `in_flight`, `unknown` or `failed` operation, confirms it with its remote reference when found, and leaves it `unknown` when not found (never `confirmed` by guess);
- `retry --key <key>` discards a known-`failed` operation so the next `work` run can plan and execute it again. `unknown` and `in_flight` operations must be reconciled first; confirmed operations are refused.

## Human clarification questions (local-first)

Questions asked by analysis, build or pre-run intake are answered **on your machine** by default; GitHub is never required. A run that asks questions during a run goes to `waiting_input` (keeping its board card in `In Progress`) and persists its question batch in SQLite (`input_requests`, migration 4). While parked, nothing is held in memory. On resume, the Core starts a new attempt in the **same worktree** with the analysis brief, every answered clarification round (`task.inputs.clarifications` and prompt context) and the existing uncommitted files, never letting the agent commit.

Three channels share the same batch ledger and can only close a batch once:

1. **Coding-agent conversation (`factory_answer_questions`) — the primary inbox:**
   - When the user's agent calls `factory_wait`/`factory_get_status`/`factory_resume_run`, an open or submitted batch is returned in the structured `nextAction` (and job result) with role, context, questions, options and recommended answers.
   - The agent shows the questions verbatim to the user, never invents answers, and calls `factory_answer_questions`; the tool stores the answers and starts/resumes the run in the same worktree. Pre-run intake questions follow the same flow and continue the same draft.
2. **Factory UI (`factory ui serve`) — optional local inbox:**
   - Serves `<factory-questions-panel>`, a **Core-owned Web Component** hosted at `/ui/core/questions.js` and injected into any dashboard page (even a custom theme that forgot it). If no `.factory/ui` was generated yet, `ui serve` serves a built-in minimal page containing the panel instead of failing.
   - The panel shows an inbox of open batches, question context, recommended answers, clickable suggested options, a text input per question, validation and error states; submitted batches are consumed once (`409` on double-submit).
   - There is **no built-in worker loop** and no automatic run pickup. Submitting answers through the UI stores the batch as submitted; the next `factory_get_status` reports `resume_run` / `factory_resume_run` (or a CLI agent can run `factory sync`). The HTTP server holds no permanent Core lock.
3. **CLI from your PC (secondary):**
   - `factory questions [--all]` lists all currently open batches.
   - `factory answer --run <id>` shows the batch in the terminal, collects answers and immediately resumes the run. `--answer q1="..." --answer q2="..."` answers non-interactively; `--save-only` only stores the answers for a later sync/agent resume. Use `--request <batch-id>` for batches from pre-run `factory intake` (the `next` output gives the continuation command).
   - `factory work ... --interactive` remains available for inline terminal prompts. If you abort with Ctrl+C, unanswered batches stay saved in SQLite.

**GitHub mirror (opt-in):** in `.factory/project.json` set `"questions": { "github_mirror": true }` (default `false`). When enabled, the factory posts an idempotent issue comment listing the open questions and explicitly asking the user to answer locally via the agent, UI or CLI. The board card stays in `In Progress`. The clarification round limit defaults to 12 and can be set with `execution.max_question_rounds` in `.factory/project.json`.

## Pre-run roles and scheduling

The pre-run roles are available as commands, each routing its role like `work`:

- `factory intake draft` turns a request into a reviewable draft work item; `factory intake approve` creates the GitHub issue only after explicit approval and puts it in the mapped `backlog` column (default `Backlog`);
- `factory plan draft` stores a draft plan and its vertical tickets; `factory plan approve` and `factory plan publish` publish them in dependency order into the mapped `backlog` column, never authorizing Ready;
- `factory research` answers a documentation question and requires every cited source to be recorded;
- `factory ready` (or `work --authorize`) is the explicit human authorization that makes a work item Ready; `factory ready` also moves the card to the mapped `ready` column when the issue exists.

`factory sync` only reconciles already-authorized work: it observes runs waiting at `awaiting_master_merge`, verifies a human merge on the production branch and moves the card to the mapped `done` column, and resumes runs whose answers were submitted through a secondary channel with `--save-only`/UI. It **never scans `Ready`**, never starts a task and posts no comments; `--every <seconds>` repeats passes with a pause (still not a daemon). Start a task explicitly with `factory_take_task` from the agent or `factory work --issue <n> --authorize` from the CLI. A failed run stays where it stopped; use `factory_resume_run`/`factory work --run` after resolving the failure.

`factory prune [--run <id>]` removes feature worktrees and role scratch directories of terminal runs (`done`, `cancelled`, `failed`); active runs and non-terminal worktrees are refused and never touched.

## Vendored skills

External skills are copied explicitly into `skills/vendor/` and are never resolved from a machine's independently installed skill folders. Each copy carries:

- `UPSTREAM.json` with repository, source path, pinned commit and license;
- the upstream license (and notice, when provided);
- an entry in `skills/upstream.lock.json`;
- per-file SHA-256 entries in `skills/checksums.sha256`.

To receive updatable skills from an upstream source, first import them into the bundle:

```sh
node scripts/vendor-import.mjs --replace
```

`check-skill-updates.sh` is read-only: it never pulls, overwrites or installs anything. It compares three things for each skill — the distributed checksums against the installed copy, the pinned commit against the tracked upstream branch, and local modifications against upstream modifications to detect conflicts:

```sh
bash scripts/check-skill-updates.sh
bash scripts/check-skill-updates.sh --skill mattpocock:tdd --diff
bash scripts/check-skill-updates.sh --json
```

Exit code `0` means no upstream change, no local change and no conflict. Exit code `1` means something changed or a check failed. Adopting an upstream change is always a separate, reviewed update to the bundle.

## Internal skills and pre-run roles

Factory-owned skills live in `skills/factory-*/` and are versioned in `skills/internal.lock.json`:

- `factory-intake` turns a request into a reviewable draft issue, or concludes that no issue is needed (its `open_questions` are persisted in `input_requests` and answered via `factory answer --request`);
- `factory-analysis` runs the read-only pre-build analysis/clarification lane with `grilling` and `domain-modeling`, returning structured `needs_input` questions or an `analysis-result` brief;
- `factory-plan` produces a spec and an acyclic graph of vertical tickets;
- `factory-docs-research` returns guidance linked to recorded sources and asks the user when documentation is missing;
- `factory-build`, `factory-qa`, `factory-security-review`, `factory-review` and the three documentation roles are the contracts of the run lanes;
- `factory-ui` generates or refines the optional personal dashboard.

```sh
node scripts/internal-skills.mjs          # regenerate the lock
npx pnpm@12.30.1 check:internal-skills    # verify it is current
```

Intake, planning and research run **before** any run exists, so they use project-scoped attempts (`project_attempts`) instead of run attempts. Their results are validated against role schemas (`schemas/intake-result.schema.json`, `plan-result.schema.json`, `research-result.schema.json`) and the Core applies every side effect:

- a draft becomes a GitHub issue only after explicit approval, through an idempotent remote operation;
- published tickets go to the mapped `backlog` column in dependency order and are never authorized as ready;
- `ready_authorized_at` is set only by an explicit human authorization (`factory_take_task` from the coding agent, `factory ready`, or `work --authorize`); a board card in `Ready` alone does not start anything;
- `runPreflight` is deterministic and blocks a run when the issue, acceptance criteria, authorization, blockers, active-run or verification configuration is missing.

## Build role

`BuildService` owns the build lane end to end:

1. `startRun` re-checks the preflight gates, creates the run and an isolated worktree on a `factory/<run-id>` branch cut from the production branch.
2. `executeBuild` composes one instruction from the internal `factory-build` contract, the vendored method skills selected by work-item kind (`tdd`, `implement`, `codebase-design`, `diagnosing-bugs`, …) and the fixed set (`ponytail`, `verification-before-completion`, `code-review`).
3. The provider writes files in the worktree and returns a structured `build-result` (implementation summary, one acceptance claim per criterion, recorded decisions, research sources).
4. The Core then verifies and applies: the role must not have committed, the result must report the worktree base HEAD, changes must exist and must not touch forbidden or secret-bearing paths. Only then does the Core commit with explicit paths, push through an idempotent remote operation and move the run to QA.

A policy violation leaves the run in `building` and preserves the worktree for inspection; nothing is committed, pushed or deleted automatically.

## QA and security lane

`QaService` runs two verification roles on the run HEAD and decides the transition itself:

1. `factory-qa` (internal contract plus vendored `qa-test-planner`, `testing-strategy`, `tdd`, `diagnosing-bugs`, `vitest`, `playwright-best-practices`, `verification-before-completion`) verifies every acceptance criterion independently of the builder's report and reports test gaps.
2. `factory-security-review` (plus vendored `pr-security-review`) reviews only the diff between the base and the reviewed HEAD.

Both roles are **read-and-run only** on the branch: scratch files go to a sibling scratch directory, and the Core rejects the attempt if the worktree changed, if a HEAD moved, if a role result is missing or invalid, or if an evidence file does not exist. Artifacts are recorded as commit-bound evidence; screenshots stay `review_required` unless privacy approval is passed explicitly.

Findings are stored with a review round, an owner and a severity:

- a failed criterion, a high test gap or a high/medium security finding at confidence ≥ 0.8 is a blocker and returns the run to `building`;
- an unverified or unreported criterion leaves the run in `qa` with a recorded finding;
- everything else advances the run to `review`.

## Review lane

`ReviewService` runs `factory-review` (internal contract plus vendored `code-review`, `codebase-design`, `ponytail-review`, `verification-before-completion`) on the run HEAD and decides where the run goes:

1. **Prior findings first.** Every open finding from earlier rounds is given to the reviewer; the Core requires one assessment per id (`fixed`, `not_fixed`, `no_longer_applies` with `file:line` evidence) and updates the stored finding. An unknown id or a missing assessment stops the review.
2. **Independent judgement.** The reviewer forms its own hypotheses from the criteria and the raw diff before reading the builder's and QA's reports, and reruns verification itself.
3. **Core rerun.** When verification commands are supplied, the Core reruns them in a detached worktree at the reviewed HEAD; a failure is a blocking QA finding.
4. **Routing.** A `blocker` finding owned by `build` returns the run to `building`; one owned by `qa` returns it to `qa`. A `conclusion: "changes_requested"` with any build/qa-owned `blocker` or `should_fix` finding (new or prior `not_fixed`) also routes the run back to `building`/`qa`. Over-engineering never blocks; a human decision, an unassessed prior finding or an `unverified` conclusion keeps the run in `review` with a `next` action explaining that the findings must be fixed before retrying.

The reviewer is read-only on the branch, like QA: scratch files go to a sibling directory and any worktree change rejects the attempt.

## Preview environments

`createEnvironment` builds the adapter named by `preview.adapter` and validates its `preview.config` against a per-adapter schema:

| Adapter | What it does |
|---|---|
| `manual` | The user makes the feature available with the project's own method; the factory only checks the URL and records the request. |
| `existing_command` | Runs the project's own command for the feature worktree; the started process belongs to the run. |
| `storybook` | The same, with an optional `ready_path` for the Storybook iframe. |
| `docker_compose` | Starts `docker compose up -d <service>` under a project name generated for the run. |
| `kubernetes` | Runs the configured `kubectl` command with `--context` and `--namespace` passed explicitly. |

Rules shared by every adapter:

- an environment that is already healthy is **reused, never touched**: the preview waits for the user to point it at the worktree, and confirmation requires the healthcheck;
- a process or project is started only when nothing is running and `start_if_needed` is set;
- the factory stops only what it started, and nothing at all with `stop_policy: "never"`;
- a shared Compose project, a configured Kubernetes context or namespace and any pre-existing process are never stopped, restarted or reconfigured;
- a preview that never becomes healthy is torn down (what the run started) and fails with `preview_start_failed`; preparation is idempotent per run and HEAD.

Commands run without a shell, and adapters are injectable (`fetch`, process launcher, command runner), so the test suite exercises them without Docker or Kubernetes.

## GitHub adapter and full run

`GhGitHubProvider` implements the same reader/writer contract as the in-memory stub, using the authenticated `gh` CLI:

- reads issues, comments, pull requests, diffs, checks and project items (paginated);
- writes issues, comments, pull requests and project status, embedding a hidden operation marker in created issues, comments and pull requests so a lost response can be reconciled; board updates use the configured Status option IDs (falling back to default/legacy column names for projects without a mapping);
- merges **only** a pull request whose base is the configured test branch, at the expected HEAD; a pull request targeting the production branch is refused;
- distinguishes a missing CLI, a command failure and an unknown outcome (which stops retries until reconciliation).

Reconciliation never trusts the GitHub search index alone, because it is eventually consistent: a marker created seconds ago may not be indexed. `reconcileOperation` first searches, then scans the most recent issues and pull requests directly (repeating the scan a few times), and returns `confirmed` only when it has seen the marker. When nothing is found the outcome stays `unknown`, never `failed`: a comment marker can live on an issue outside the scanned window, and a wrong `failed` would invite a duplicate mutation.

`RunOrchestrator` drives one run from `building` to the next human gate: build → QA → review → preview → documentation → local approval, then, after the human approval, test integration → test verification → production pull request → awaiting the human merge. It stops at every human gate, waiting state, bounce or failure and never approves or merges production on its own. A preview is auto-confirmed only when the run started the instance itself; a reused environment waits for the user.

The documentation gate for the production pull request is `DocumentationReviewGate`: it requires the approved review evidence that the documentation lane records at the run HEAD and only falls back to `RepositoryDocumentationGate` (file presence) when no review evidence exists, for example in a project without the documentation roles.

## Documentation lane (M3)

`DocumentationService` runs three roles while the run is in `documentation`, all on the run branch:

1. `factory-docs-user` observes the running application in the browser and writes the user manual and screenshots. Its context policy forbids source code, diffs and builder reports; a black-box perspective is enforced by contract, not by trust.
2. `factory-docs-technical` reads the code and the user manual and writes the technical manual and the feature map (`.factory/feature-map.json`), which links each feature to both documents.
3. `factory-docs-review` reviews coverage, traceability, agreement with the code and screenshot safety.

The Core enforces the rules:

- a role may write only under the documentation paths; anything else is `docs_unexpected_path`;
- every screenshot must live under the assets path, be a real raster image matching its extension and stay within the size limit, and it is recorded as commit-bound evidence with `review_required` privacy by default;
- the feature map must satisfy its schema;
- required features are computed from the feature map plus what the user role observed, and a feature without both documents blocks approval;
- the Core commits and pushes the documentation, records the new HEAD without bouncing the run, and advances to local approval only on an approved review.

`factory docs bootstrap [--url <preview-url>]` creates or aligns the documentation of a project on a dedicated branch and opens a draft pull request to the production branch; it never merges. Its three documentation roles are routed through the configured provider profiles like every other role (no separate `--model` flag).

## Setup (M3)

`factory setup` writes a validated `.factory/project.json` (with a backup of any previous file) from explicit answers: project, branches, test integration mode, preview adapter, documentation paths and verification commands. `factory setup --show` prints the current configuration, and `factory doctor` reports the documentation present in the project.

## Providers and routing (M4)

The Core never talks to a model directly: it routes every role to a **profile**, and a profile names one adapter and one model. Profiles are personal (`.factory/local.json`), role assignments are shared (`.factory/project.json`):

```json
{
  "providers": {
    "default_profile": "local",
    "profiles": {
      "local": { "provider": "opencode", "model": "kimi-k3.1-pro" },
      "independent": { "provider": "claude_code", "model": "sonnet" },
      "http": { "provider": "openrouter", "model": "qwen/qwen3", "options": { "credential": "openrouter" } }
    }
  }
}
```

```json
{ "providers": { "default_profile": "local", "roles": { "review": { "profile": "independent", "independent_from": ["build"] } } } }
```

- four adapters: `opencode`, `claude_code` (`claude -p --output-format json`), `codex` (`codex exec --json`) and `openrouter` (HTTP chat completions);
- the OpenCode adapter streams `opencode run --format json` line by line and stops the CLI after its terminal `step_finish` (any reason other than `tool-calls`), so a browser or server left in the background by an agent cannot keep the lane alive until the budget expires; text parts are grouped by message and the last complete attempt JSON wins, so repeated final answers (for example after a background job finishes) never corrupt the result;
- tool enforcement differs by adapter and is reported in each manifest's `capabilities.tool_enforcement`: `core` means the Core executes every tool under the task policy (HTTP adapter); `allowlist` means the CLI is restricted to the tools the task allows (Claude Code `--allowedTools`); `sandbox` is the CLI sandbox level (Codex); `prompt` means the CLI keeps its own tools and only outputs and writes are verified by the Core (OpenCode);
- `independent_from` is enforced by the Core: a role that declares independence from another role is refused when both would run on the same adapter (`provider_independence_violation`);
- capability gates stay in force, so a role that needs a browser never lands on an adapter without one (`provider_capability_missing`). An OpenCode profile can declare honest overrides under `options.capabilities` (boolean flags such as `browser`, `webSearch`, `webFetch`) and a restricted custom agent with `options.agent`;
- credentials are referenced, never stored: a profile points at a credential entry of `.factory/local.json`, and only environment credentials are read today (keychain references fail with `credential_unsupported`);
- `factory providers` prints the routing of all fifteen roles; `factory providers --check` adds a health check per role.

**Trust boundary:** with a CLI adapter (`opencode`, `codex`, `claude_code`) the local agent binary can still read files or run commands its own configuration permits; the Core enforces transitions, workspace writes, paths and contracts, but for OpenCode in particular the `docs_user` black-box rule and `allowed_tools` are contractual, not technically prevented. Use the HTTP adapter or a restricted custom agent profile when hard tool isolation is required.

The HTTP adapter is provider-independent by construction: the model never touches the machine. The Core offers it only the tools the task allows (`list_files`, `read_file`, `write_file`, `run_shell`), executes them itself inside the workspace and refuses a path outside the workspace or the allowed paths, any access to `.git`, and any command that would commit, push, merge or open a pull request.

`factory ui`, the Core API, `factory sentry` and the multi-project commands are described below.

## Projects, statistics and the Core API (M4)

Every project is registered with its own configuration hash, and runs, attempts, findings, approvals, evidence and usage are scoped by project:

- `factory projects` lists the registered projects with their run counts;
- `factory status` and `factory stats` are scoped to the project of the current directory; `--all` aggregates every project;
- `factory setup` registers the project it configures.

`createCoreServer` exposes the same data as a local JSON API on `127.0.0.1` only: `GET /api/health`, `/api/projects`, `/api/runs`, `/api/runs/{id}` (including run question batches), `/api/stats`, `GET /api/questions` (open inbox plus `canAnswer`), and the actions `POST /api/runs/{id}/actions/{approve-local,answer,pause,resume}`. It also serves the Core questions widget at `GET /ui/core/questions.js` and injects `<factory-questions-panel>` into served HTML. A non-loopback client is refused, request bodies are size-limited and parsed as JSON, and an action that is not exposed answers `501` instead of doing something.

## Optional dashboard (M4)

The UI is optional and per-user. `/factory-ui` (internal skill `skills/factory-ui/`) generates a static dashboard under `.factory/ui`, which is git-ignored and never part of the project:

- `factory ui generate --theme <theme>` runs the routed `ui` role with the internal skill, validates the result against the guard and reports the files and endpoints used;
- `factory ui validate` refuses a dashboard that references the network, uses inline handlers or `eval`, ships an unsupported file type, exceeds the size limit or calls an endpoint outside the Core API;
- `factory ui serve` serves the Core API and the validated dashboard on loopback — or a built-in fallback page with the questions inbox if no dashboard exists — with optional run actions unless `--read-only` is passed; there is no background worker or automatic task pickup;
- the theme is presentation only: it changes no data, no endpoint and no state; `<factory-questions-panel>` is Core-owned and injected even into custom themes.

## Sentry integration (M4)

`factory sentry connect` discovers the organization and project from the token when they are unambiguous, and writes the integration into `.factory/project.json` with a credential reference in `.factory/local.json`. The token itself is never written. `factory setup` attempts the same auto-connect when `SENTRY_AUTH_TOKEN` is present and reports the outcome without failing.

`factory sentry issues` reads unresolved issues of the configured environment and imports, as **draft** work items, only the issues that pass the configured `min_events` and `min_users` thresholds. A draft is never authorized and never published automatically; `review_only` creates nothing.

The live smoke adds a gated GitHub check on a disposable repository (`FACTORY_TEST_LIVE_GITHUB=1`, `FACTORY_TEST_REPOSITORY=owner/name`); it reports `skipped` while the CLI or the target repository is unavailable.

## Provider conformance and hardening

`runProviderConformance` drives one provider through build, QA, security review, review, preview and the documentation gate on a disposable project, and reports where it stopped, which contract violations the Core caught, whether the agent committed on its own and whether any merge was attempted:

```sh
npx pnpm@12.30.1 eval:providers
FACTORY_TEST_LIVE_PROVIDER=1 npx pnpm@12.30.1 eval:providers   # adds the real OpenCode provider
```

ScriptedProvider with `conformingBehaviours()` is the reference agent. The offline suite also proves that the Core catches a provider that omits a structured result, commits by itself or lets a verification role modify the worktree. A second offline report drives the same run through the **HTTP adapter** — the model answers only with tool calls and a final JSON object — and reaches the same local-approval gate with no violation, which shows that the provider-independent path obeys the same contracts.

A failure is reported with its code **and** the validation errors behind it (`failure.details`), so a live run can be diagnosed without replaying it.

## Role prompts (M5)

Every composed role prompt carries what the agent cannot guess:

1. **the work item** — issue number, title, description and numbered acceptance criteria;
2. **factual context** — workspace, base and reviewed HEAD, scratch directory, preview URL, documentation paths;
3. **the attempt envelope** — the exact top-level fields, the allowed `status`, and the rule that `checks` and `findings` stay empty because the Core derives them from `result`. An `artifacts` entry is accepted only with the full evidence shape;
4. **the result contract** — the JSON Schema of the role's `result`, injected verbatim from `schemas/`, so enum values and required fields are never guessed;
5. **the file contracts a role writes** — for instance the exact shape of the feature map.

Each of these was found by a live run, not by a review: the first live conformance showed an agent answering `needs_input` because it had no work item; the first live `factory work` showed a technical role inventing the feature-map shape and a documentation reviewer using a `class` outside its enum. An agent told only to "follow the role contract" invents field names, and the Core rejects a result that is otherwise correct.

A failed documentation round is discarded, so the next attempt starts from a clean worktree instead of leaving the run stranded; a worktree that was already dirty before the lane started is never touched.

The hardening suite covers what a long-running factory has to survive: resume after a restart without duplicated attempts or a changed run contract, pause and resume, evidence invalidation after a HEAD change, remote operations with an unknown outcome that are never retried, and a production pull request that is never merged automatically.

## Contracts and configuration

JSON Schemas in `schemas/` are the canonical contract definitions. After changing one, regenerate and verify the TypeScript types:

```sh
npx pnpm@12.30.1 generate:schemas
npx pnpm@12.30.1 check:schemas
```

Project configuration lives in `.factory/project.json`. Personal overrides and credential references live in `.factory/local.json`, which must not be committed. Secret values are rejected by the configuration loader; use environment-variable or keychain references instead.
