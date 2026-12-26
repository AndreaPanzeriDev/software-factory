import { execFile } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { runOnboard, buildProviderProfiles } from "../src/setup/index.js";
import { isValidVerificationCommand, mergeGitignore, parseGitHubRemote } from "../src/setup/project-detection.js";
import type { CommandResult, CommandOptions, CommandRunner } from "../src/setup/command-runner.js";
import { createTestWorkspace } from "./helpers/workspace.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function makeLocalRepo(workspaceRoot: string): Promise<string> {
  const root = resolve(workspaceRoot, "repo");
  await mkdir(root, { recursive: true });
  await execFileAsync("git", ["init", "--initial-branch=master", root]);
  await git(root, ["config", "user.name", "Onboard Test"]);
  await git(root, ["config", "user.email", "onboard@example.invalid"]);
  await writeFile(resolve(root, "README.md"), "# sandbox\n");
  await git(root, ["add", "README.md"]);
  await git(root, ["commit", "-m", "Initial commit"]);
  await git(root, ["remote", "add", "origin", "https://github.com/test-owner/sandbox.git"]);
  // Remote git operations (fetch/push/ls-remote) are mocked by the runner; local git commands run for real.
  await git(root, ["update-ref", "refs/remotes/origin/master", "refs/heads/master"]);
  return root;
}

interface FakeState {
  calls: Array<{ command: string; args: string[]; input?: string }>;
  remoteBranches: Set<string>;
  options: Array<{ id?: string; name: string; color: string; description: string }>;
  createProjectCalls: number;
  failVerify: boolean;
}

function createOnboardRunner(root: string, state: FakeState): CommandRunner {
  return {
    async run(command: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
      state.calls.push({ command, args, ...(options.input !== undefined ? { input: options.input } : {}) });
      if (command === "git") {
        if (args[0] === "fetch" || args[0] === "pull") return { code: 0, stdout: "", stderr: "" };
        if (args[0] === "ls-remote") {
          const branch = args.at(-1)!.replace("refs/heads/", "");
          return { code: 0, stdout: state.remoteBranches.has(branch) ? `sha\trefs/heads/${branch}\n` : "", stderr: "" };
        }
        if (args[0] === "push") {
          const ref = args.at(-1)!;
          if (ref.includes(":")) {
            const target = ref.split(":")[1]!.replace("refs/heads/", "");
            state.remoteBranches.add(target);
          } else {
            state.remoteBranches.add(ref.replace("refs/heads/", ""));
          }
          return { code: 0, stdout: "", stderr: "" };
        }
      }
      if (command === "/bin/sh") {
        return { code: state.failVerify ? 1 : 0, stdout: "verify-output", stderr: "" };
      }
      if (command === "gh") {
        if (args[0] === "auth" && args[1] === "status") {
          return { code: 0, stdout: "", stderr: "Logged in to github.com\n  - Token scopes: 'gist', 'project', 'repo'\n" };
        }
        if (args[0] === "repo" && args[1] === "view") {
          return { code: 0, stdout: JSON.stringify({ viewerPermission: "ADMIN", defaultBranchRef: { name: "master" } }), stderr: "" };
        }
        if (args[0] === "project" && args[1] === "list") {
          return { code: 0, stdout: JSON.stringify({ projects: [{ number: 9, title: "Existing open" }] }), stderr: "" };
        }
        if (args[0] === "project" && args[1] === "create") {
          state.createProjectCalls += 1;
          return { code: 0, stdout: JSON.stringify({ number: 42 }), stderr: "" };
        }
        if (args[0] === "api" && args[1] === "graphql") {
          const body = JSON.parse(options.input ?? "{}") as { query: string; variables: Record<string, unknown> };
          if (body.query.includes("updateProjectV2Field")) {
            state.options = (body.variables.options as Array<{ id?: string; name: string; color: string; description: string }>).map((option) => ({
              ...(option.id ? { id: option.id } : { id: `new-${option.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}` }),
              name: option.name,
              color: option.color,
              description: option.description,
            }));
          }
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                repositoryOwner: {
                  projectV2: {
                    id: "PVT_1",
                    number: 42,
                    title: "Test project",
                    closed: false,
                    fields: {
                      nodes: [{ id: "FIELD_STATUS", name: "Status", options: state.options }],
                    },
                  },
                },
              },
            }),
            stderr: "",
          };
        }
      }
      // Local git commands run for real against the disposable repository.
      try {
        const result = await execFileAsync(command, args, { cwd: options.cwd ?? root });
        return { code: 0, stdout: result.stdout, stderr: result.stderr };
      } catch (error) {
        const failure = error as { code?: number; stdout?: string; stderr?: string };
        return { code: failure.code ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? String(error) };
      }
    },
  };
}

function freshState(): FakeState {
  return {
    calls: [],
    remoteBranches: new Set(["master"]),
    options: [{ id: "todo-id", name: "Todo", color: "BLUE", description: "to do" }],
    createProjectCalls: 0,
    failVerify: false,
  };
}

describe("onboarding pure helpers", () => {
  it("parses GitHub remotes and manages gitignore idempotently", () => {
    expect(parseGitHubRemote("git@github.com:owner/repo.git")).toEqual({ owner: "owner", name: "repo", httpsUrl: "https://github.com/owner/repo" });
    expect(parseGitHubRemote("https://github.com/owner/repo.git")).toEqual({ owner: "owner", name: "repo", httpsUrl: "https://github.com/owner/repo" });
    expect(parseGitHubRemote("/tmp/local/remote.git")).toBeUndefined();
    const once = mergeGitignore("node_modules/\n");
    const twice = mergeGitignore(once);
    expect(once).toBe(twice);
    expect(once).toContain("/software-factory/");
    expect(once).toContain(".factory/local.json");
    expect(once).toContain(".factory/worktrees/");
  });

  it("rejects verification placeholders and builds capability-safe profiles", async () => {
    expect(isValidVerificationCommand("<comando-di-test>")).toBe(false);
    expect(isValidVerificationCommand("<test command>")).toBe(false);
    expect(isValidVerificationCommand("pnpm run test")).toBe(true);
    expect(isValidVerificationCommand("cat < input.txt")).toBe(true);

    const oc = await buildProviderProfiles({ provider: "opencode" });
    expect(oc.defaultProfile).toBe("local");
    expect(oc.profiles.local?.model).toBe("deepseek-v4.1-flash");
    expect(oc.roles).toEqual({});

    await expect(buildProviderProfiles({ provider: "openrouter", model: "x/y" })).rejects.toMatchObject({
      code: "onboard_capability_unsatisfied",
    });

    const hybrid = await buildProviderProfiles({ provider: "openrouter", model: "vendor/model", browserProvider: "opencode" });
    expect(hybrid.roles).toEqual({ docs_user: { profile: "browser" }, docs_research: { profile: "browser" } });
    expect(hybrid.credentials?.openrouter).toEqual({ type: "env", name: "OPENROUTER_API_KEY" });

    const codexHybrid = await buildProviderProfiles({ provider: "codex", model: "gpt-test", browserProvider: "opencode" });
    expect(codexHybrid.roles).toEqual({ docs_user: { profile: "browser" } });
  });
});

describe("runOnboard offline orchestration", () => {
  it("configures repo, branches, Project Status Backlog, local.json and commits only shared config", async () => {
    const workspace = await createTestWorkspace();
    try {
      const root = await makeLocalRepo(workspace.root);
      const state = freshState();
      const runner = createOnboardRunner(root, state);
      const result = await runOnboard(
        {
          projectRoot: root,
          yes: true,
          githubProject: 42,
          skipProviderCheck: true,
          skipVerifyRun: false,
        },
        { runner, env: { FACTORY_HOME: workspace.factoryHome } },
      );

      expect(result.status).toBe("configured");
      expect(result.branches).toEqual({ production: "master", test: "test", testCreated: true });
      expect(result.githubProject).toMatchObject({ owner: "test-owner", number: 42 });
      expect(state.options.map((option) => option.name)).toEqual([
        "Todo",
        "Backlog",
        "In Progress",
        "Review",
        "Done",
      ]);
      expect(state.options.find((option) => option.name === "Todo")?.id).toBe("todo-id");
      expect(result.statusColumns).toEqual({
        backlog: "new-backlog",
        ready: "todo-id",
        in_progress: "new-in-progress",
        review: "new-review",
        done: "new-done",
      });
      const statusUpdates = state.calls.filter((call) => call.command === "gh"
        && call.args[0] === "api"
        && call.args[1] === "graphql"
        && (call.input ?? "").includes("updateProjectV2Field"));
      expect(statusUpdates).toHaveLength(1);
      const updateVariables = (JSON.parse(statusUpdates[0]!.input!) as {
        variables: { options: Array<{ id?: string; name: string; color: string; description: string }> };
      }).variables;
      expect(updateVariables.options.map((option) => option.name)).toEqual([
        "Todo",
        "Backlog",
        "In Progress",
        "Review",
        "Done",
      ]);
      // Existing options keep their id/name/color: nothing is renamed or reordered.
      expect(updateVariables.options[0]).toMatchObject({ id: "todo-id", name: "Todo", color: "BLUE", description: "to do" });
      expect(updateVariables.options.slice(1).every((option) => option.id === undefined)).toBe(true);

      const localPath = resolve(root, ".factory/local.json");
      const localMode = (await stat(localPath)).mode & 0o777;
      expect(localMode).toBe(0o600);
      const localJson = JSON.parse(await readFile(localPath, "utf8")) as { providers: { default_profile: string; profiles: Record<string, { model: string }> } };
      expect(localJson.providers.default_profile).toBe("local");
      expect(localJson.providers.profiles.local?.model).toBe("deepseek-v4.1-flash");

      const projectJson = JSON.parse(await readFile(resolve(root, ".factory/project.json"), "utf8")) as {
        providers: { default_profile: string };
        branches: { production: string; test: string };
        project: { github_project: { status_columns?: Record<string, string> } };
      };
      expect(projectJson.providers.default_profile).toBe("local");
      expect(projectJson.branches.test).toBe("test");
      expect(projectJson.project.github_project.status_columns).toEqual({
        backlog: "new-backlog",
        ready: "todo-id",
        in_progress: "new-in-progress",
        review: "new-review",
        done: "new-done",
      });

      // local.json is gitignored and never committed; project.json is committed.
      const trackedLocal = await git(root, ["ls-files", ".factory/local.json"]);
      expect(trackedLocal).toBe("");
      expect(await git(root, ["log", "-1", "--format=%s"])).toBe("chore: configure software factory");
      expect(await git(root, ["status", "--porcelain"])).toBe("");

      // Idempotent rerun with the same Project number: no second project creation,
      // no second Status-options mutation and no empty commit.
      const updatesBeforeRerun = state.calls.filter((call) => call.command === "gh"
        && call.args[0] === "api"
        && call.args[1] === "graphql"
        && (call.input ?? "").includes("updateProjectV2Field")).length;
      const second = await runOnboard(
        { projectRoot: root, yes: true, githubProject: 42, skipProviderCheck: true, skipVerifyRun: true },
        { runner, env: { FACTORY_HOME: workspace.factoryHome } },
      );
      expect(second.commit.created).toBe(false);
      expect(second.commit.pushed).toBe(true);
      expect(state.createProjectCalls).toBe(0);
      expect(state.calls.filter((call) => call.command === "gh"
        && call.args[0] === "api"
        && call.args[1] === "graphql"
        && (call.input ?? "").includes("updateProjectV2Field")).length).toBe(updatesBeforeRerun);
    } finally {
      await workspace.cleanup();
    }
  });

  it("asks the user to map existing Status columns and creates missing ones with editable names", async () => {
    const workspace = await createTestWorkspace();
    try {
      const root = await makeLocalRepo(workspace.root);
      const state = freshState();
      state.remoteBranches.add("test");
      state.options = [
        { id: "opt-ideas", name: "Ideas", color: "GRAY", description: "custom backlog" },
        { id: "opt-todo", name: "Todo", color: "BLUE", description: "default" },
        { id: "opt-doing", name: "Doing", color: "YELLOW", description: "custom doing" },
      ];
      const runner = createOnboardRunner(root, state);
      const selections = ["id:opt-ideas", "id:opt-todo", "id:opt-doing", "new", "new"];
      const enteredNames = ["In review", ""];
      const selectQuestions: string[] = [];
      const inputQuestions: string[] = [];
      const prompter = {
        async select(question: string, _choices: ReadonlyArray<{ value: string; label: string }>): Promise<string> {
          selectQuestions.push(question);
          return selections.shift() ?? "new";
        },
        async input(question: string, _defaultValue?: string): Promise<string> {
          inputQuestions.push(question);
          return enteredNames.shift() ?? "";
        },
        async confirm(): Promise<boolean> {
          return false;
        },
      };
      const result = await runOnboard(
        {
          projectRoot: root,
          yes: false,
          githubProject: 42,
          model: "deepseek-v4.1-flash",
          verify: ["true"],
          skipProviderCheck: true,
          skipVerifyRun: true,
          commit: false,
        },
        { runner, prompter, env: { FACTORY_HOME: workspace.factoryHome } },
      );
      expect(selectQuestions).toHaveLength(5);
      expect(selectQuestions.join("\n")).toContain('"backlog"');
      expect(selectQuestions.join("\n")).toContain('"review"');
      expect(inputQuestions).toHaveLength(2);
      expect(result.statusColumns).toEqual({
        backlog: "opt-ideas",
        ready: "opt-todo",
        in_progress: "opt-doing",
        review: "new-in-review",
        done: "new-done",
      });
      expect(state.options.map((option) => option.name)).toEqual(["Ideas", "Todo", "Doing", "In review", "Done"]);
      expect(state.options.slice(0, 3).map((option) => option.id)).toEqual(["opt-ideas", "opt-todo", "opt-doing"]);
      const projectJson = JSON.parse(await readFile(resolve(root, ".factory/project.json"), "utf8")) as {
        project: { github_project: { status_columns: Record<string, string> } };
      };
      expect(projectJson.project.github_project.status_columns).toEqual(result.statusColumns);
    } finally {
      await workspace.cleanup();
    }
  });

  it("maps custom columns non-interactively with explicit name/ID overrides", async () => {
    const workspace = await createTestWorkspace();
    try {
      const root = await makeLocalRepo(workspace.root);
      const state = freshState();
      state.options = [
        { id: "i1", name: "Ideas", color: "GRAY", description: "" },
        { id: "r1", name: "Queue", color: "GREEN", description: "" },
        { id: "p1", name: "Doing", color: "YELLOW", description: "" },
      ];
      const runner = createOnboardRunner(root, state);
      const result = await runOnboard(
        {
          projectRoot: root,
          yes: true,
          githubProject: 42,
          statusColumns: {
            backlog: "i1",
            ready: "Queue",
            in_progress: "p1",
            review: "In review",
            done: "Done",
          },
          skipProviderCheck: true,
          skipVerifyRun: true,
          commit: false,
        },
        { runner, env: { FACTORY_HOME: workspace.factoryHome } },
      );
      expect(result.statusColumns).toEqual({
        backlog: "i1",
        ready: "r1",
        in_progress: "p1",
        review: "new-in-review",
        done: "new-done",
      });
      expect(state.options.map((option) => option.name)).toEqual(["Ideas", "Queue", "Doing", "In review", "Done"]);
      expect(state.options.slice(0, 3).map((option) => option.id)).toEqual(["i1", "r1", "p1"]);
      const updatesBefore = state.calls.filter((call) => call.command === "gh"
        && call.args[0] === "api"
        && call.args[1] === "graphql"
        && (call.input ?? "").includes("updateProjectV2Field")).length;
      expect(updatesBefore).toBe(1);

      // Re-running without flags reuses the saved option-ID mapping instead of creating duplicates.
      const second = await runOnboard(
        { projectRoot: root, yes: true, githubProject: 42, skipProviderCheck: true, skipVerifyRun: true, commit: false },
        { runner, env: { FACTORY_HOME: workspace.factoryHome } },
      );
      expect(second.statusColumns).toEqual(result.statusColumns);
      expect(state.options.map((option) => option.name)).toEqual(["Ideas", "Queue", "Doing", "In review", "Done"]);
      expect(state.calls.filter((call) => call.command === "gh"
        && call.args[0] === "api"
        && call.args[1] === "graphql"
        && (call.input ?? "").includes("updateProjectV2Field")).length).toBe(updatesBefore);
    } finally {
      await workspace.cleanup();
    }
  });

  it("creates a GitHub Project in non-interactive mode and verifies mutation adds Backlog", async () => {
    const workspace = await createTestWorkspace();
    try {
      const root = await makeLocalRepo(workspace.root);
      const state = freshState();
      const runner = createOnboardRunner(root, state);
      const result = await runOnboard(
        { projectRoot: root, yes: true, skipProviderCheck: true, skipVerifyRun: true, provider: "openrouter", model: "vendor/model", browserProvider: "opencode", commit: false },
        { runner, env: { FACTORY_HOME: workspace.factoryHome } },
      );
      expect(result.githubProject.number).toBe(42);
      expect(state.createProjectCalls).toBe(1);
      expect(result.providers.roles.docs_user).toEqual({ profile: "browser" });
      const localJson = JSON.parse(await readFile(resolve(root, ".factory/local.json"), "utf8")) as { providers: { default_profile: string } };
      expect(localJson.providers.default_profile).toBe("local");
    } finally {
      await workspace.cleanup();
    }
  });

  it("refuses verification placeholders, failed baseline verify, unrelated dirty tree and dry-run side effects", async () => {
    const workspace = await createTestWorkspace();
    try {
      const root = await makeLocalRepo(workspace.root);
      await expect(runOnboard(
        { projectRoot: root, yes: true, verify: ["<comando-di-test>"], skipProviderCheck: true },
        { runner: createOnboardRunner(root, freshState()) },
      )).rejects.toMatchObject({ code: "onboard_invalid_verification" });

      const failing = freshState();
      failing.failVerify = true;
      await expect(runOnboard(
        { projectRoot: root, yes: true, verify: ["false-command"], skipProviderCheck: true },
        { runner: createOnboardRunner(root, failing) },
      )).rejects.toMatchObject({ code: "onboard_verification_failed" });

      await writeFile(resolve(root, "dirty.txt"), "unrelated");
      await expect(runOnboard(
        { projectRoot: root, yes: true, skipVerifyRun: true, skipProviderCheck: true },
        { runner: createOnboardRunner(root, freshState()) },
      )).rejects.toMatchObject({ code: "onboard_worktree_dirty" });
    } finally {
      await workspace.cleanup();
    }
  });

  it("dry run writes nothing and skips remote mutations", async () => {
    const workspace = await createTestWorkspace();
    try {
      const root = await makeLocalRepo(workspace.root);
      const state = freshState();
      const result = await runOnboard(
        { projectRoot: root, yes: true, dryRun: true, skipProviderCheck: true, githubProject: 42 },
        { runner: createOnboardRunner(root, state) },
      );
      expect(result.status).toBe("dry_run");
      expect(state.createProjectCalls).toBe(0);
      expect(state.calls.some((call) => call.command === "git" && call.args[0] === "push")).toBe(false);
      await expect(stat(resolve(root, ".factory/project.json"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(resolve(root, ".gitignore"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await workspace.cleanup();
    }
  });
});
