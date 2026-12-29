# Installation guide

This guide is for the person using the factory on their own machine. For the daily
workflow after setup see [usage.md](usage.md).

The factory is personal and single-user. It listens only on `127.0.0.1` and assumes
the person running it is the only human actor. Use disposable repositories while you
try it.

## Choose your installation path (two alternatives)

You can install Software Factory in **two different, alternative ways**. Choose **one**
of the two paths below: the prerequisites are specific to each path, not cumulative.

|                                                      | **Option A: container installation**                                                                                                                | **Option B: native host installation (from zero)**                                                              |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| How it works                                         | A guided script builds a container image from a local checkout of the factory and runs everything inside that container.                            | You install the toolchain and dependencies directly on your OS and run `factory` natively.                      |
| What you install on the host                         | **Only `bash`, `git`, and Docker or Podman** (running, with your user allowed to use it). Nothing else.                                             | The full host prerequisites: Node.js 24+, pnpm 12.30.1, Git, `gh`, and your agent provider CLI (or API access). |
| Where Node, pnpm, `gh`, agent CLIs and Chromium live | Already installed inside the container image. You do **not** install them on the host.                                                              | Installed on your host, under your normal user environment.                                                     |
| Where logins and credentials live                    | Logins live in `<project>/software-factory/home/` (after import from host auth or interactive container login); API keys go in `<project>/software-factory/.env`. | Host `~/.config/gh`, the host agent CLI auth store, and `.factory/local.json` (credential references only).     |
| How you run `factory` afterwards                     | Through the generated wrapper: `./software-factory/bin/factory <command>` from the project root.                                                    | `factory` directly (via an alias/wrapper or `node /path/to/dist/cli/main.js <command>`).                        |
| Platform and entry point                             | Linux, Docker or Podman — jump to [Option A](#option-a-container-installation-docker-or-podman-linux).                                              | Any host OS with Node 24 — jump to [Option B](#option-b-native-installation-from-zero-on-your-host).            |

If you choose **Option A**, skip the native prerequisites and the host build section of
Option B entirely: Node 24 and pnpm listed there are **not** required on your machine.

## Option A: container installation (Docker or Podman, Linux)

This is the "from zero inside the container" path: it builds a complete environment
(dependencies and agent tools included) inside a container with one guided command. It
builds from your **local source checkout** of `software-factory`, so the code inside the
image is the branch you have checked out.

**Host prerequisites for Option A only** (nothing else is needed on the host):
- `bash` and `git` (the script uses host `git` to inspect the repository and its
  `.gitignore` before entering the container).
- **Docker or Podman** installed and working for your user (for Podman rootless, standard
  `subuid`/`subgid` ranges must be configured). The script does not run `sudo` or install
  Docker/Podman for you.
- Network access to download base packages, `gh`, agent CLIs and build dependencies
  during the image build, and your GitHub/model accounts for authentication.

Everything else — Node 24, pnpm `12.30.1`, `gh`, OpenCode/Claude Code/Codex binaries and
Chromium — is built into the image. If `gh` or the chosen agent CLI is already logged in on
your host, setup offers to import that authentication into the container's persistent
`software-factory/home/` (see [Host authentication reuse](#host-authentication-reuse));
otherwise it guides interactive logins inside the container.

Clone the factory repository once (you can keep this checkout anywhere), then run the
wizard **inside the project repository** the factory will work on:

```sh
git clone https://github.com/AndreaPanzeriDev/software-factory.git software-factory
cd /path/to/your-project
bash /path/to/software-factory/scripts/setup-container.sh
```

The wizard asks two main choices at the terminal:
1. **Container engine:** `docker` or `podman`.
2. **Agent provider:** OpenCode, Claude Code, Codex, or an OpenAI-compatible HTTP API
   (OpenRouter profile with a custom `base_url` and API key in `.env`).

If the chosen provider lacks a browser for the `docs_user` role (for example Codex or
OpenRouter), it offers to route `docs_user` (and `docs_research` when needed) to an
OpenCode profile. Its authentication is imported from the host OpenCode login (or guided
with `opencode auth login` inside the container if none is available).

What it creates in `<project>/software-factory/` (a local directory, **not** a nested
Git repository):

```text
software-factory/            # mode 700, added to .gitignore and verified with git check-ignore
├── Containerfile            # copy of the Containerfile template used for the build
├── .env                     # mode 600: API keys only, never used at image build time
├── home/                    # persistent container HOME: imported or container logins live here (mode 700)
├── state/                   # persistent FACTORY_HOME (SQLite DB, logs, evidence)
├── runtime.env              # non-secret runtime settings used by the wrapper
└── bin/factory              # wrapper that runs factory CLI commands inside the container
```

It also gitignores `.factory/local.json`, `.factory/backups/`, `.factory/worktrees/` and
`.factory/ui/` so local profiles, backups and worktrees do not pollute the target repo.
`.factory/project.json` stays tracked: after confirmation `factory onboard` commits and
pushes only `.factory/project.json` and `.gitignore` to the production branch, because
feature worktrees are cut from production.

How it runs:
- The image is built locally from the factory checkout (`container/Containerfile`) with
  Node 24, pnpm `12.30.1`, git, `gh`, Chromium (for browser documentation screenshots)
  and the selected agent CLI(s), built with the host UID/GID so files are not owned by root.
- Secrets are **never** passed as Docker/Podman build arguments. API keys come from `.env`
  at runtime. `gh`, OpenCode, Claude Code and Codex authentication is stored in
  `software-factory/home/` (mode 600 files inside a mode 700 directory): by default the
  wizard imports an existing host login when available, otherwise it guides an interactive
  login inside the container. The host login files themselves are never modified; see
  [Host authentication reuse](#host-authentication-reuse).
- A background container stays alive (it is not `--rm` per command) and `./software-factory/bin/factory`
  executes commands inside it with `docker exec` / `podman exec`. This keeps preview processes
  started by the factory alive while a run waits at a human gate.
- The project is bind-mounted at the **same absolute path** inside and outside the
  container, so worktree paths match what you open in your IDE. On Podman the wizard uses
  `--userns=keep-id`; on Linux it forwards `SSH_AUTH_SOCK` when an SSH agent is running.
- No `docker.sock` is mounted by default, so `docker_compose` previews are not used from
  this container. Default preview is auto-detected (`existing_command` or `storybook` with
  `start_if_needed: true` when a dev script exists, otherwise `manual`).

After container creation and logins, the wizard runs `factory onboard` inside the
container. It detects origin, default production branch and verification command from
the stack (and runs that verification on the current baseline — placeholders like
`<comando-di-test>` are rejected), creates/pushes the `test` branch if missing, selects or
creates an **open** GitHub Project under the repository owner, then maps the factory's
five stages (`backlog`, `ready`, `in_progress`, `review`, `done`) to the Project's actual
`Status` columns. Existing columns are never renamed or reordered: onboarding asks which
column corresponds to each stage and, when a stage is missing, asks to create it with a
default name (`Backlog`, `Ready`, `In Progress`, `Review`, `Done`) that you can change.
The chosen GitHub option IDs are saved in `.factory/project.json`
(`project.github_project.status_columns`), together with `.factory/local.json` (`0600`,
credential references only), then provider health checks run. Re-running `factory onboard`
reuses the same IDs and only asks again for columns that are missing or unmapped.

Use the wrapper from the project root just like `factory`:

```sh
./software-factory/bin/factory status
./software-factory/bin/factory agent install --agent claude_code   # or codex, opencode
# from your coding agent: ask it to list tasks and take an issue from Ready
./software-factory/bin/factory work --issue 1 --authorize          # CLI alternative
./software-factory/bin/factory work --run <run-id> --confirm-preview
./software-factory/bin/factory approve-local --run <run-id> --actor <you>
```

Non-interactive or scripted usage and dry runs:

```sh
# Inspect the plan without writing files or touching containers (does not require podman installed)
bash /path/to/software-factory/scripts/setup-container.sh --dry-run --yes --engine podman --provider opencode

# Non-interactive (requires gh already logged in inside the container's home, or .env set; use --skip-onboard to prepare first)
bash /path/to/software-factory/scripts/setup-container.sh --engine docker --provider opencode --model deepseek-v4.1-flash --yes

# Prepare/build only, without running factory onboard (for example to log in first)
bash /path/to/software-factory/scripts/setup-container.sh --engine docker --provider openrouter --model vendor/model \
  --base-url https://openrouter.ai/api/v1 --browser-provider opencode --skip-onboard
```

Notes on non-interactive mode (`--yes`): interactive logins are never prompted; setup
automatically imports available host authentication into `software-factory/home/` when
`gh`/agent CLIs are installed and logged in on the host. If host auth is unavailable, log in
inside the container first (for example `docker exec -it ... gh auth login` or rerun with
`--skip-onboard` and log in) before onboarding. Use `--no-host-auth` to force isolation and
`--use-host-auth` to import explicitly. For API-key profiles put `KEY=value` in
`software-factory/.env` before starting the container. If you edit `.env` later, rerun
`setup-container.sh --skip-build` so the running container picks up the new environment.

<a id="host-authentication-reuse"></a>

### Host authentication reuse in the container

The container has its own persistent `HOME` (`software-factory/home/`). Setup can copy the
needed authentication into that directory once, leaving the container independent
afterwards and never modifying host files:

- **Default (`auto`):** in interactive mode setup asks before importing each available host
  login; with `--yes` it imports whatever host authentication is available without prompts.
- **`--use-host-auth`:** import host authentication without asking (also overrides an
  existing container login for GitHub/OpenCode when explicitly forced).
- **`--no-host-auth`:** old isolated behavior; always use container-only authentication.
- **`--no-login`:** skip auth setup (host import is skipped too unless `--use-host-auth` is
  passed explicitly).

Imported authentication, per provider:

- **GitHub CLI:** uses `gh auth token` on the host and pipes the token over stdin into
  `gh auth login --with-token` inside the container (never in argv, logs or build args);
  requires the host token to have the `project` scope (interactive setup offers
  `gh auth refresh -s project` on the host if missing).
- **OpenCode:** pipes `opencode auth export` on the host into `opencode auth import` inside
  the container.
- **Codex:** copies `~/.codex/auth.json` and `~/.codex/config.toml` (if present) to
  `software-factory/home/.codex/` with mode 600.
- **Claude Code:** copies available auth/config files (`~/.claude.json`,
  `~/.claude/.credentials.json`, `~/.claude/settings.json`, `~/.claude/auth.json`) when the
  host is logged in; if the host uses a non-exportable keychain credential, setup falls
  back to the in-container login.
- Existing valid container logins are kept in `auto` mode; they are only replaced with
  `--use-host-auth` or a normal forced re-import.

Because imported authentication lives in `software-factory/home/`, deleting that directory
(for example with `scripts/uninstall-factory.sh`) permanently removes those imported
credentials. The factory's own project configuration (`.factory/project.json` and
`.factory/local.json`) is already shared through the bind-mounted project directory.

The generated agent configs in the project point at the wrapper binary, so a coding
agent on the host can start the `factory mcp` stdio server through
`docker exec -i` (no port mapping needed). The optional browser UI command
`factory ui serve` is **not exposed through the container port mapping** by default:
run through the wrapper it binds `127.0.0.1` inside the container. For a browser
inbox on your host PC, use a host installation (or a host-network / explicit
port-forward setup).

## Option B: native installation from zero on your host

Follow this path when you do **not** want containers and want `factory` to run directly on
your machine.

### Prerequisites for Option B (host prerequisites)

You need **all** of these installed on the host before building:

- **Node.js 24 or newer** (`node --version`, verify with `which node` that a version
  manager is actually active and not shadowed by an older system Node).
- **pnpm 12.30.1**. If Corepack is unavailable, invoke it through `npx` as shown below.
- **Git** with push access to the project repository (and a configured `user.name` and
  `user.email`).
- **GitHub CLI (`gh`)** installed on the host and logged in to the account that can write
  the project repository and its GitHub Project (Project access requires the `project`
  token scope, not just `repo`):

  ```sh
  gh auth status
  gh auth refresh -s project   # only if the `project` scope is missing
  ```

- **An agent provider** on the host. The simplest is OpenCode (`opencode` on your `PATH`)
  with a subscription or API access to a model. Claude Code, Codex and any
  OpenAI-compatible HTTP endpoint through OpenRouter are also supported. See
  [Provider profiles](#provider-profiles).

- Optional: a Sentry token (`SENTRY_AUTH_TOKEN`) for the Sentry integration.

### Build and verify on the host

Clone the factory repository and install its dependencies with Node 24 active in the same
shell (the native SQLite dependency is compiled for the Node version used during install):

```sh
git clone <factory-repository-url> software-factory
cd software-factory
npx --yes pnpm@12.30.1 install --frozen-lockfile
npx --yes pnpm@12.30.1 typecheck
npx --yes pnpm@12.30.1 build
npx --yes pnpm@12.30.1 test
```

The compiled CLI is `dist/cli/main.js`. To call it from any project directory, create
a small wrapper or alias pointing to this absolute path, for example:

```sh
alias factory='node /absolute/path/to/software-factory/dist/cli/main.js'
```

Every command is also runnable as `node /absolute/path/to/software-factory/dist/cli/main.js <command>`.

The default local state directory is `~/.factory` (`%APPDATA%/Factory` on Windows).
Set `FACTORY_HOME` to isolate a test or use another location:

```sh
export FACTORY_HOME=/path/to/isolated/factory-home
```

<a id="existing-project-board-or-repository-configuration"></a>

## Existing project, existing board or existing local config

Three different things can already exist before you run setup. Treat them separately:

1. **The repository** (already cloned, production/test branches or work already on it).
2. **The local factory configuration** (`.factory/project.json` and `.factory/local.json`, and any runs/work items already in the local SQLite DB).
3. **The GitHub Project board** (an open Project V2 under the repository owner, possibly with existing columns, cards and runs).

### Choosing the existing GitHub Project (no duplicate board)

`factory onboard` does not have a dedicated "board-only migration" command; it reads and
maps the Project `Status` options as part of a full onboarding pass, without renaming or
reordering existing columns.

- With **`--github-project <number>`** (for example `--github-project 6`), `factory onboard`
  updates **exactly that open Project number** (closed Projects are refused) and never
  creates a new Project. This is the
  recommended way to target an existing board.
- Without `--github-project` in **interactive** mode, choose the existing Project from the
  prompt list. Choosing *Create new Project* (or declining a prompt and re-creating) creates
  another Project.
- Without `--github-project` in **`--yes` (non-interactive)** mode, onboarding reuses an open
  Project only if its title exactly matches `--project-title` or
  `<project name> — Software Factory`; otherwise it creates a new one.
- `factory setup --github-project <number>` only writes `.factory/project.json` and
  registers it locally. **It does not inspect the GitHub Project's `Status` options.**
  Without a saved mapping, status updates fall back to the default/legacy names
  (`Backlog`, `Ready`, `In Progress`, `Review` or `Pull Request`, `Done`). Use
  `factory onboard --github-project <number>` to map custom columns and save the IDs.

### What happens to existing cards and columns during `onboard`

Onboarding adapts to the existing `Status` single-select options without renaming,
reordering or deleting them:

| Existing column | What onboarding does |
| --- | --- |
| Any existing `Status` option | Offered as a choice when mapping each factory stage; its ID, name, color, description and order stay unchanged. |
| `Todo` / `To Do` | Suggested for the `ready` stage if no `Ready` column exists; never renamed automatically. |
| `Pull Request` | Suggested for the `review` stage if no `Review` column exists; never renamed automatically. |
| Custom option (for example `Ideas`, `Queue`, `Doing`, `In review`) | You can map it to any of the five stages; extra unmapped columns are preserved untouched. |
| Missing stage column | Onboarding asks you to create one, proposing `Backlog`, `Ready`, `In Progress`, `Review` or `Done`; you can type a different name before creation. |
| Duplicate `Status` option IDs in mapping | Refused per stage; one column cannot serve two factory stages. |

If a Project has no `Status` single-select field, onboarding stops with
`project_status_field_missing`: add a `Status` field on GitHub or choose another Project.
The resulting `project.github_project.status_columns` mapping stores the GitHub option
IDs, so renaming a mapped column later on GitHub keeps working. If an option is deleted
or recreated, status updates fail with `project_status_column_missing` until you rerun
`factory onboard` to remap it.

In non-interactive `--yes` mode you can pass `--status-backlog <column>`,
`--status-ready <column>`, `--status-in-progress <column>`, `--status-review <column>`
and `--status-done <column>` (column name or option ID) to map custom columns; missing
ones are created with those names. Without flags, onboarding matches the default names
and the `Todo` / `Pull Request` legacy aliases, then creates the remaining defaults.

### Consequences for pre-existing work items and runs

- **The mapped `ready` column is a staging area, not a queue.** Nothing scans Ready:
  cards only start when you explicitly ask your coding agent to take one
  (`factory_take_task`) or run `factory work --issue <n> --authorize`. Moving a card
  into Ready does not start a run by itself.
- **Taking from Ready needs an acceptance checklist** (`- [ ] ...`) in the GitHub
  issue body, or stored criteria on a local work item (for example from `intake
  approve` or `plan publish`). If preflight fails, the tool returns the error in the
  conversation and the card stays in `ready`.
- **Active local runs are not duplicated.** Taking an issue that already has an active
  run is refused with its run id/state; continue it with `factory_resume_run` or
  `factory_get_status`.
- **`factory work --issue <n> --authorize` is an explicit CLI alternative** that
  authorizes and starts the run immediately and moves the card to `in_progress`.
- **Runs started before this workflow (or outside it)** are not automatically adopted.
  Continue them with their local run id (`factory work --run <run-id>` or
  `factory_resume_run`).

### Safe procedure for an already configured repository

1. Commit or stash unrelated repository changes so the work tree is clean. There is
   no worker loop to stop.
2. **Check the existing columns** on GitHub and decide which one represents each factory
   stage (`backlog`, `ready`, `in_progress`, `review`, `done`). Existing columns may keep
   any name; nothing starts automatically from the column you assign to `ready`.
3. **Run onboarding to record the mapping (preserving existing options):**

   ```sh
   # Container installation (Option A)
   ./software-factory/bin/factory onboard --github-project <number> --no-commit --skip-verify-run

   # Native installation (Option B)
   factory onboard --github-project <number> --no-commit --skip-verify-run
   ```

   Onboarding asks which existing column maps to each stage and, for missing stages,
   asks to create a column proposing `Backlog`, `Ready`, `In Progress`, `Review`,
   `Done` (editable). The chosen GitHub option IDs are saved in
   `.factory/project.json` under `project.github_project.status_columns`; existing
   options are never renamed, reordered or deleted. For non-interactive automation pass
   `--status-backlog <column>`, `--status-ready <column>`, `--status-in-progress <column>`,
   `--status-review <column>` and `--status-done <column>` together with `--yes`; missing
   names are created. `--dry-run` does not read/update board columns or write files.

   These flags skip committing/pushing the config files and skip running baseline
   verification, **but onboarding still switches to and pulls the production branch,
   may create/push a missing `test` branch, runs provider health checks, and rewrites
   `.factory/project.json`, `.factory/local.json` and `.gitignore` locally**. Review
   the diff afterwards; commit/push the updated `status_columns` mapping when ready.
4. Verify `.factory/project.json` contains all five `status_columns` option IDs and inspect
   which cards are in the column mapped to `ready`.
5. Install the agent MCP integration for the clients you use:
   `factory agent install --agent claude_code,codex,opencode` (or
   `./software-factory/bin/factory agent install --agent ...` for Option A). Then open
   the repository in your coding agent and ask it to list the factory tasks and take
   one from Ready.

## Project configuration reference

> **Which path uses this section?**
> - **Option A (container):** the wizard has **already** created `.factory/project.json`
>   and `.factory/local.json` for you through `factory onboard`, and persisted your
>   container logins. You normally do not need to run the steps below; skip to
>   [Preview environment](#3-preview-environment) or [First run checklist](#first-run-checklist).
>   Whenever an example below runs `factory ...`, use `./software-factory/bin/factory ...`
>   instead so the command runs inside your project container. To adjust provider
>   profiles later, edit `<project>/.factory/local.json` and verify with
>   `./software-factory/bin/factory providers --check` (or run
>   `./software-factory/bin/factory onboard` again to repeat the guided prompts inside
>   the container).
> - **Option B (native host):** complete the following steps after the host build, using
>   your `factory` alias/wrapper.

## Prepare the project repository (primarily for Option B)

All commands other than the global ones run **inside the project repository** you
want the factory to work on. Clone that repository and make sure it has the production
branch and the test branch, for example `master` and `test`:

```sh
cd /path/to/your-project
gh auth status
```

### 1. Write `.factory/project.json`

For guided setup on an interactive terminal (or `--yes` with flags), `factory onboard`
goes further than `setup`: it checks `gh` auth and the `project` scope, verifies repository
write permission and remote branches, creates/pushes the test branch if needed, selects
or creates an open GitHub Project and maps the `Status` columns for the five factory
stages (defaults `Backlog`, `Ready`, `In Progress`, `Review`, `Done`; existing column
names are preserved and stored as option IDs), writes
`.factory/local.json` and `.factory/project.json` with capability-aware provider profiles,
gitignores local state, runs baseline verification and commits/pushes the shared config.

The manual alternative is `factory setup` from the project root. Its defaults are production
branch `master`, test branch `test`, a pull request toward `test`, preview adapter
`manual`, and documentation under `docs/`.

```sh
factory setup \
  --id my-project \
  --name "My project" \
  --repository owner/my-project \
  --github-project 1 \
  --verify "pnpm test"
```

Useful optional flags:

- `--production <branch>` and `--test <branch>`: branch names (they must differ).
- `--test-pr off`: integrate directly into `test` instead of opening a pull request.
- `--preview-adapter manual|existing_command|docker_compose|kubernetes|storybook`:
  how the preview is provided.
- `--preview-url <url>` and `--preview-health-path <path>`: where the preview is
  checked.
- `--preview-command <command...>` for `existing_command` or `storybook`;
  `--preview-service`, `--preview-compose-file`, `--preview-context`,
  `--preview-namespace`, `--preview-up`, `--preview-down` for Compose or Kubernetes.
- `--verify <command...>`: verification commands used for the test branch and the
  production pull request. At least one is required by the preflight checks; pass it
  once or edit the file afterwards.

`factory setup` validates the configuration, writes a backup of any previous file
under `.factory/backups/`, and registers the project in the local database.
`factory setup --show` prints the resolved configuration. `factory doctor` checks the
database, configuration and whether user/technical documentation exists.

`setup` writes `preview.start_if_needed: false` by default. With the default
`reuse_running: true`, the factory reuses an environment you already started and
waits for you to confirm it. If you want the factory to start and own the preview
process, set `preview.start_if_needed` to `true` in `.factory/project.json` (for
example for `existing_command` or `docker_compose`).

<a id="provider-profiles"></a>

### 2. Provider profiles in `.factory/local.json`

Profiles are personal and stay in `.factory/local.json`, which must not be committed.
The file is validated by the same schema as the project configuration. A minimal
configuration for OpenCode:

```json
{
  "schema_version": 1,
  "providers": {
    "default_profile": "local",
    "profiles": {
      "local": { "provider": "opencode", "model": "deepseek-v4.1-flash" }
    }
  }
}
```

All fifteen roles use the default profile unless `.factory/project.json` assigns a
role to another profile. For example, to require that review runs on a different
adapter from build:

Add a second profile to `.factory/local.json`:

```json
{
  "providers": {
    "default_profile": "local",
    "profiles": {
      "local": { "provider": "opencode", "model": "deepseek-v4.1-flash" },
      "independent": { "provider": "claude_code", "model": "sonnet" }
    }
  }
}
```

and assign the role in `.factory/project.json`:

```json
{
  "providers": {
    "default_profile": "local",
    "roles": { "review": { "profile": "independent", "independent_from": ["build"] } }
  }
}
```

The Core refuses a role whose `independent_from` would resolve to the same adapter
as the role it must be independent from (`provider_independence_violation`).

Profiles can carry an `options` object:

| Provider | Required `model` | Optional `options` |
| --- | --- | --- |
| `opencode` | model name | `agent` (a restricted OpenCode agent), `capabilities` (honest boolean overrides such as `browser`, `webSearch`, `webFetch`) |
| `claude_code` | model name | `bare` (true/false), `mcp_config`, `mcp_tools` |
| `codex` | model name | `sandbox` (`read-only`, `workspace-write`, `danger-full-access`) |
| `openrouter` | model name | `credential` (credential reference), `base_url` |

Credentials are references, never literals. Put the environment variable name in
`.factory/local.json` and the value in your shell environment:

```json
{
  "schema_version": 1,
  "providers": {
    "default_profile": "local",
    "profiles": {
      "http": {
        "provider": "openrouter",
        "model": "your-model",
        "options": { "credential": "openrouter" }
      }
    }
  },
  "credentials": {
    "openrouter": { "type": "env", "name": "OPENROUTER_API_KEY" }
  }
}
```

Only environment credentials are read today. Keychain references are rejected with
`credential_unsupported`.

Check the routing and provider health from the project root:

```sh
factory providers
factory providers --check
```

Credentials must never appear in `.factory/project.json` or `.factory/local.json` as
literal values; the configuration loader rejects secret-like fields and values.

### 3. Preview environment

The preview is how you inspect the worktree before approving it. Choose one adapter:

- **`manual`** (default): you run or point your existing local environment at the
  worktree yourself; the factory checks the URL and waits for your confirmation.
- **`existing_command`**: the factory knows the project's command, for example
  `./scripts/preview.sh`. It reuses a healthy environment by default and never stops
  or restarts processes it did not start.
- **`docker_compose`**, **`kubernetes`**, **`storybook`**: same rules with the
  corresponding service or namespace configuration.

The default preview URL is `http://127.0.0.1:3000` and the health path is `/`. Adjust
them with `--preview-url` and `--preview-health-path` if your project serves
elsewhere.

### Local questions and Factory UI options

Every run starts with a read-only analysis phase (`factory-analysis` + `grilling` +
`domain-modeling`) that can pause with structured questions on your PC. The primary
way to answer is the conversation with your coding agent (MCP tools
`factory_wait`/`factory_get_status` return the batch, `factory_answer_questions`
submits the answers and resumes the run). The local Factory UI (`factory ui serve`,
no background worker), `factory questions` / `factory answer --run <id>`, and inline
`factory work ... --interactive` remain optional secondary channels. The board card
stays in `In Progress` and GitHub is not required.

Optional settings in `.factory/project.json` (both optional; defaults shown):

```json
{
  "execution": {
    "max_concurrent_runs": 1,
    "max_attempts_per_role": 3,
    "no_progress_cycles": 3,
    "max_question_rounds": 12
  },
  "questions": {
    "github_mirror": false
  }
}
```

- `execution.max_question_rounds` caps the number of clarification batches per run
  (default `12`).
- `questions.github_mirror` (`true`/`false`, default `false`) posts an informational,
  idempotent issue comment when a question batch opens, telling you to answer locally.
  It never changes the fact that answers go through local channels.

Note on container Option A: `./software-factory/bin/factory ui serve` serves loopback
**inside** the container and is not mapped to the host browser by default (see the
Option A section above). Use `factory answer` / `factory work --interactive` through the
wrapper, or run `factory ui serve` from a native installation to answer in your host browser.

## Optional integrations

### Sentry

With `SENTRY_AUTH_TOKEN` exported:

```sh
factory sentry connect
factory sentry issues --limit 25
```

`connect` discovers organization and project when the token is unambiguous and
writes the integration into `.factory/project.json` with a credential reference in
`.factory/local.json`. `issues` imports eligible issues as **draft** work items; they
still need human triage and explicit authorization to run (publish/move the card to
`Ready` and ask your coding agent to take it, or run `factory ready`). `factory setup`
attempts the same auto-connect when the token is present.

### GitHub

The factory uses the authenticated `gh` CLI. `gh auth status` must show a logged-in
account with repository write access and access to the configured GitHub Project.
The test and production branches must exist on the remote; the factory creates only
feature branches, documentation branches and pull requests.

## First run checklist

For **Option B (native host)** run:

```sh
cd /path/to/your-project
factory doctor
factory providers --check
factory status
```

For **Option A (container)** run the same checks through the wrapper from the project root:

```sh
cd /path/to/your-project
./software-factory/bin/factory doctor
./software-factory/bin/factory providers --check
./software-factory/bin/factory status
```

Then follow [usage.md](usage.md) to prepare an issue, run it through the human gates
and close the production pull request (with `./software-factory/bin/factory` instead of
`factory` when using Option A).

<a id="uninstall-factory"></a>

## Uninstall Software Factory from a project

To remove an existing installation **from a project directory**, run the helper script
inside that project's Git repository (from the software-factory checkout):

```sh
# Container installation (Option A) or native installation (Option B)
bash /path/to/software-factory/scripts/uninstall-factory.sh --dry-run
bash /path/to/software-factory/scripts/uninstall-factory.sh
```

`--dry-run` only prints what was found and what would be removed. Without flags the
script asks confirmation for each group before changing anything; `--yes` runs
non-interactively and `--force` allows removing a running container and worktrees with
uncommitted changes. Close any open coding-agent session using the factory MCP server
first.

**What it removes (after confirmation):**

- **Container installation:** the managed container `sf-<slug>-<hash>` only when its
  labels prove it belongs to this project (`software-factory.project-dir` matches the
  current project directory), then the local image `software-factory-local:<slug>-<hash>`
  when no other container uses it.
- **Project-local state:** `software-factory/` (wrapper `bin/factory`, `runtime.env`,
  `.env` with API keys, `home/` with saved logins, `state/` with the SQLite DB and logs).
  This is **permanent**: credentials and logins stored there are lost.
- **Local `.factory` data:** `.factory/local.json`, `.factory/backups/`,
  `.factory/ui/` and Git worktrees registered under `.factory/worktrees/` (through
  `git worktree remove` + prune). Dirty worktrees are skipped unless `--force` is passed.
- **Native installation:** the project row in `$FACTORY_HOME/factory.db` (default
  `~/.factory/factory.db`) with `PRAGMA foreign_keys = ON`, so its runs, attempts,
  work items, plans and question batches cascade. It refuses while active runs exist
  unless `--force` is passed. The script uses Python or Node's built-in SQLite when no
  `sqlite3` CLI is installed.

**What it keeps by default:**

- `.factory/project.json` (tracked in Git) and `.gitignore` are **not** modified. Pass
  `--clean-repo` to stage removal of `.factory/project.json` (`git rm`) and remove only
  the exact Software Factory lines from `.gitignore`. The script never commits or pushes.
- `software-factory/`, container/image, host database registration and local `.factory`
  artifacts can be excluded individually with `--keep-state`, `--keep-container`,
  `--keep-db`, `--keep-local`.
- The software-factory source checkout and **everything on GitHub** (issues, pull
  requests, branches such as `factory/*`, `test`, and the Project board) are never
  touched by the script. Close or archive them manually if desired.

`factory prune` is different: it only deletes worktrees/scratch directories of terminal
runs and does not uninstall the factory.

## Troubleshooting setup

- `onboard_production_pull_failed` with `.gitignore` in the conflict output: an earlier
  setup run or manual edit left `.gitignore` dirty before the pull to the production
  branch. The current `setup-container.sh` writes factory ignore entries only after
  `factory onboard` (or at the end for `--skip-onboard`), and onboarding now restores a
  `.gitignore` whose only extra lines are the Software Factory entries before pulling;
  commit or stash any other `.gitignore` changes and rerun. You can also fix the tree
  manually with `git checkout -- .gitignore && git pull --ff-only origin <branch>`.
- `invalid_repository`: use `--repository owner/name`.
- `config_branches_conflict`: production and test branches must differ.
- `environment_config_invalid`: a preview adapter requires its own command/service
  options (for example `--preview-command` for `existing_command`).
- `provider_profile_not_found`: no profile with that name exists in
  `.factory/local.json`; add it or change the role assignment.
- `provider_capability_missing`: the selected model lacks a capability a role needs
  (for example `docs_user` needs `browser`). Choose another profile or declare the
  capability honestly in the profile options.
- `config_secret_field` / `config_secret_detected`: remove literal secrets or
  secret-named fields from configuration files and use credential references.
- `project_status_column_missing`: the GitHub Project has no usable `Status` column for a
  factory stage, or a saved option ID was deleted/recreated. Re-run
  `factory onboard --github-project <number>` to remap columns; existing options are kept.
- `config_duplicate_status_column`: two stages map to the same GitHub Status option ID;
  edit `project.github_project.status_columns` in `.factory/project.json`.
- `onboard_status_column_name_conflict` / `onboard_status_columns_duplicate`: a new column
  used an existing name, or the same existing column was chosen for two stages; rerun
  onboarding and pick distinct options/names.
- `onboard_project_closed` / `project_status_field_missing`: reopen/choose an **open**
  Project that has a `Status` single-select field.
- `gh_not_installed` / `gh_command_failed`: install `gh`, run `gh auth status`, check
  network access. `gh` calls time out after 120 seconds.
- `doctor` warns that documentation is incomplete: run `factory docs bootstrap` or add
  both manuals, and use the documentation lane on a real run.
