import { readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { FactoryError } from "../errors/factory-error.js";
import type { LocalConfig, Profile } from "../contracts/generated/local-config.js";
import { loadProjectConfiguration } from "../config/load.js";
import { ProviderRouter, routingConfigFromProject } from "../agents/router.js";
import { defaultCommandRunner, defaultInteractiveRunner, type CommandRunner, type InteractiveRunner } from "./command-runner.js";
import { ghAuthScopes, ensureRepositoryAccess, ensureStatusColumns, resolveGitHubProject, type StatusColumnPrompter } from "./github-onboard.js";
import {
  DEFAULT_ONBOARD_GITIGNORE,
  detectPreviewConfiguration,
  detectVerificationCandidates,
  isOnlyOnboardChanges,
  isValidVerificationCommand,
  mergeGitignore,
  parseGitHubRemote,
  sanitizeProjectId,
} from "./project-detection.js";
import { buildProviderProfiles, type ProviderKind } from "./provider-bootstrap.js";
import { createTerminalPrompter, type OnboardPrompter } from "./prompter.js";
import { readLocalConfigOptional, writeLocalConfig } from "./local-config-store.js";
import { writeProjectConfiguration } from "./setup-service.js";
import type { SetupAnswers } from "./setup-service.js";
import type { ProjectStatus, StatusColumns } from "../projects/project-status.js";
import { installAgentIntegrations, type AgentClient, type AgentIntegrationResult } from "./agent-integration.js";

export interface OnboardOptions {
  projectRoot: string;
  yes?: boolean;
  dryRun?: boolean;
  id?: string;
  name?: string;
  repository?: string;
  githubProject?: number;
  projectTitle?: string;
  production?: string;
  test?: string;
  provider?: ProviderKind;
  model?: string;
  baseUrl?: string;
  credentialEnv?: string;
  mcpConfig?: string;
  browserProvider?: ProviderKind;
  browserModel?: string;
  browserBaseUrl?: string;
  browserCredentialEnv?: string;
  verify?: string[];
  skipVerifyRun?: boolean;
  allowFailedVerify?: boolean;
  previewAdapter?: NonNullable<SetupAnswers["preview"]>["adapter"];
  previewUrl?: string;
  previewCommand?: string[];
  commit?: boolean;
  skipProviderCheck?: boolean;
  /** Explicit mapping of factory stages to existing/new Project Status column IDs or names. */
  statusColumns?: Partial<Record<ProjectStatus, string>>;
  /** Agent clients whose project-local MCP integration should be installed. */
  agents?: AgentClient[];
  /** Optional explicit argv for the MCP server written into agent configs. */
  agentCommand?: string[];
}

export interface OnboardDependencies {
  runner?: CommandRunner;
  interactiveRunner?: InteractiveRunner;
  prompter?: OnboardPrompter;
  env?: NodeJS.ProcessEnv;
}

export interface OnboardResult {
  status: "configured" | "dry_run";
  projectRoot: string;
  repository: string;
  id: string;
  branches: { production: string; test: string; testCreated: boolean };
  githubProject: { owner: string; number: number; title: string };
  statusColumns?: StatusColumns;
  verification: string[];
  preview: { adapter: string; url: string };
  providers: { defaultProfile: string; roles: Record<string, { profile: string }> };
  health: Array<{ profile: string; provider: string; status: string }>;
  files: { project: string; local: string; gitignore: string };
  commit: { requested: boolean; created: boolean; pushed: boolean; sha?: string };
  integrations?: AgentIntegrationResult;
  warnings: string[];
  next: string[];
}

async function mustRun(
  runner: CommandRunner,
  command: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number } = {},
  errorCode = "onboard_command_failed",
): Promise<string> {
  const result: { stdout: string; stderr: string; code: number } = await runner.run(command, args, options);
  if (result.code !== 0) {
    throw new FactoryError({
      code: errorCode,
      message: `${command} ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`,
      details: { code: result.code },
    });
  }
  return result.stdout.trim();
}

async function remoteBranchExists(runner: CommandRunner, root: string, branch: string): Promise<boolean> {
  const result = await runner.run("git", ["ls-remote", "--heads", "origin", `refs/heads/${branch}`], {
    cwd: root,
    timeoutMs: 120_000,
  });
  if (result.code !== 0) {
    throw new FactoryError({
      code: "onboard_branch_query_failed",
      message: `Unable to query remote branch ${branch}: ${result.stderr.trim()}`,
    });
  }
  return result.stdout.trim() !== "";
}

function isNonEmptyCommandArray(command: string[] | undefined): command is string[] {
  return Array.isArray(command) && command.length > 0 && command.every((part) => part.trim() !== "");
}

function stripManagedGitignoreLines(text: string): string {
  const managed = new Set<string>(DEFAULT_ONBOARD_GITIGNORE);
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !managed.has(line.trim()))
    .join("\n")
    .replace(/\n+$/, "");
}

/**
 * An older setup-container run may have appended the factory entries to .gitignore
 * before onboarding switched to production; a dirty .gitignore then blocks the
 * fast-forward pull when the remote production branch also changed it. Restore the
 * file to HEAD only when the working diff consists solely of managed factory lines:
 * onboarding merges them again after the pull. Non-factory .gitignore edits are left
 * alone and reported as a dirty tree.
 */
async function restoreFactoryOnlyGitignoreChanges(runner: CommandRunner, root: string): Promise<void> {
  const status = await runner.run("git", ["status", "--porcelain", "--", ".gitignore"], { cwd: root });
  if (status.code !== 0 || status.stdout.trim() === "") return;
  const working = await readFile(resolve(root, ".gitignore"), "utf8").catch(() => undefined);
  const head = await runner.run("git", ["show", "HEAD:.gitignore"], { cwd: root });
  const headExists = head.code === 0;
  if (working !== undefined) {
    if (stripManagedGitignoreLines(working) !== stripManagedGitignoreLines(headExists ? head.stdout : "")) {
      throw new FactoryError({
        code: "onboard_worktree_dirty",
        message: "Commit or stash your .gitignore changes before onboarding (only Software Factory ignore entries are managed automatically).",
      });
    }
    if (headExists) {
      await mustRun(runner, "git", ["checkout", "HEAD", "--", ".gitignore"], { cwd: root });
    } else {
      await rm(resolve(root, ".gitignore"), { force: true });
    }
    return;
  }
  if (headExists) {
    await mustRun(runner, "git", ["checkout", "HEAD", "--", ".gitignore"], { cwd: root });
  }
}

async function checkProviders(root: string, env: NodeJS.ProcessEnv, runnerProfiles: ProviderBootstrapProfiles): Promise<Array<{ profile: string; provider: string; status: string }>> {
  const loaded = await loadProjectConfiguration({ projectRoot: root });
  const router = new ProviderRouter(routingConfigFromProject(loaded.config), {
    env,
    credentials: loaded.config.credentials ?? {},
  });
  const checked = new Set<string>();
  const health: Array<{ profile: string; provider: string; status: string }> = [];
  for (const entry of router.describe()) {
    if (checked.has(entry.profile)) continue;
    checked.add(entry.profile);
    const provider = runnerProfiles[entry.profile] ?? entry.provider;
    const result = await router.route(entry.role).provider.healthCheck();
    health.push({ profile: entry.profile, provider, status: result.status });
  }
  return health;
}

type ProviderBootstrapProfiles = Record<string, string>;

export async function runOnboard(
  options: OnboardOptions,
  dependencies: OnboardDependencies = {},
): Promise<OnboardResult> {
  const runner = dependencies.runner ?? defaultCommandRunner;
  const interactiveRunner = dependencies.interactiveRunner ?? defaultInteractiveRunner;
  const env = dependencies.env ?? process.env;
  const nonInteractive = Boolean(options.yes);
  const dryRun = Boolean(options.dryRun);
  if (!nonInteractive && !dryRun && !dependencies.prompter && !process.stdin.isTTY) {
    throw new FactoryError({
      code: "onboard_interactive_required",
      message: "Onboarding needs an interactive terminal, or pass --yes with the required flags for non-interactive setup",
    });
  }
  const prompter: OnboardPrompter = dependencies.prompter ?? createTerminalPrompter();
  const warnings: string[] = [];
  const createdPrompter = !dependencies.prompter;

  try {
    const gitRoot = await mustRun(runner, "git", ["rev-parse", "--show-toplevel"], {}, "onboard_not_git_repo");
    const root = resolve(options.projectRoot || gitRoot);

    // Git identity: configure locally from prompts when missing.
    const userNameResult = await runner.run("git", ["config", "user.name"], { cwd: root });
    let userName = userNameResult.code === 0 ? userNameResult.stdout.trim() : "";
    if (!userName) {
      if (nonInteractive || dryRun) {
        throw new FactoryError({ code: "onboard_git_identity_missing", message: "git user.name is not configured" });
      }
      userName = await prompter.input("Git author name");
      if (!userName) throw new FactoryError({ code: "onboard_git_identity_missing", message: "git user.name is required" });
      await mustRun(runner, "git", ["config", "--local", "user.name", userName], { cwd: root });
    }
    const userEmailResult = await runner.run("git", ["config", "user.email"], { cwd: root });
    const userEmail = userEmailResult.code === 0 ? userEmailResult.stdout.trim() : "";
    if (!userEmail) {
      if (nonInteractive || dryRun) {
        throw new FactoryError({ code: "onboard_git_identity_missing", message: "git user.email is not configured" });
      }
      const email = await prompter.input("Git author email");
      if (!email) throw new FactoryError({ code: "onboard_git_identity_missing", message: "git user.email is required" });
      await mustRun(runner, "git", ["config", "--local", "user.email", email], { cwd: root });
    }

    const remoteUrl = await mustRun(runner, "git", ["remote", "get-url", "origin"], { cwd: root }, "onboard_remote_missing");
    const parsedRemote = parseGitHubRemote(remoteUrl);
    const repository = options.repository ?? (parsedRemote ? `${parsedRemote.owner}/${parsedRemote.name}` : "");
    const parts = repository.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new FactoryError({
        code: "invalid_repository",
        message: "Repository must be owner/name (pass --repository when origin is not a GitHub URL)",
      });
    }
    const owner = parts[0]!;
    const name = parts[1]!;
    const repositoryRemote = parsedRemote?.httpsUrl ?? remoteUrl;
    const id = options.id ?? sanitizeProjectId(name);
    const projectName = options.name ?? name;
    const testBranch = options.test ?? "test";

    // Provider profiles and capability-aware role assignments are validated before any remote writes.
    const providerKind: ProviderKind = options.provider ?? "opencode";
    let model = options.model;
    if (!model && !nonInteractive) {
      model = await prompter.input("Model to use", providerKind === "opencode" ? "deepseek-v4.1-flash" : undefined);
    }
    let browserModel = options.browserModel;
    let browserProvider = options.browserProvider;
    if (!browserProvider && !nonInteractive && providerKind !== "opencode" && !options.mcpConfig) {
      const useBrowserProfile = await prompter.confirm(
        `${providerKind} does not provide a browser for the docs_user role. Route docs_user (and docs_research when needed) to an OpenCode profile?`,
        true,
      );
      if (useBrowserProfile) {
        browserProvider = "opencode";
        browserModel = browserModel ?? (await prompter.input("Browser-capable model", "deepseek-v4.1-flash"));
      }
    }
    const providerPlan = await buildProviderProfiles({
      provider: providerKind,
      ...(model ? { model } : {}),
      ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
      ...(options.credentialEnv ? { credentialEnv: options.credentialEnv } : {}),
      ...(options.mcpConfig ? { mcpConfig: options.mcpConfig } : {}),
      ...(browserProvider ? { browserProvider } : {}),
      ...(browserModel ? { browserModel } : {}),
      ...(options.browserBaseUrl ? { browserBaseUrl: options.browserBaseUrl } : {}),
      ...(options.browserCredentialEnv ? { browserCredentialEnv: options.browserCredentialEnv } : {}),
      env,
    });

    // Verification command: real commands only, validated against the current baseline.
    const candidates = await detectVerificationCandidates(root);
    let verificationCommands = options.verify?.filter((entry) => entry.trim() !== "") ?? [];
    if (verificationCommands.length === 0 && !nonInteractive) {
      const selected = await prompter.select(
        "Verification command to run for test and production checks",
        candidates.map((candidate) => ({ value: candidate, label: candidate })),
      );
      verificationCommands = [selected];
      const extra = await prompter.input("Add another verification command (leave empty for none)");
      if (extra.trim()) verificationCommands.push(extra.trim());
    }
    if (verificationCommands.length === 0) verificationCommands = [candidates[0] ?? "git diff --check"];
    for (const command of verificationCommands) {
      if (!isValidVerificationCommand(command)) {
        throw new FactoryError({
          code: "onboard_invalid_verification",
          message: `Invalid verification command (empty or placeholder): ${command}`,
        });
      }
    }
    if (!dryRun && !options.skipVerifyRun) {
      for (const command of verificationCommands) {
        const result = await runner.run("/bin/sh", ["-c", command], { cwd: root, timeoutMs: 300_000 });
        if (result.code !== 0 && !options.allowFailedVerify) {
          const outputTail = `${result.stdout}\n${result.stderr}`.trim().slice(-800);
          throw new FactoryError({
            code: "onboard_verification_failed",
            message: `Verification command failed on the current baseline: ${command}. Install project dependencies if needed, or pass --skip-verify-run after reviewing it.${outputTail ? `\n${outputTail}` : ""}`,
            details: { command, output: `${result.stdout}\n${result.stderr}`.slice(-2000) },
          });
        }
        if (result.code !== 0) warnings.push(`Verification failed on baseline (allowed): ${command}`);
      }
    }

    const detectedPreview = await detectPreviewConfiguration(root);
    let previewAnswers: NonNullable<SetupAnswers["preview"]> = {
      ...detectedPreview,
      ...(options.previewAdapter ? { adapter: options.previewAdapter } : {}),
      ...(options.previewUrl ? { url: options.previewUrl } : {}),
      ...(isNonEmptyCommandArray(options.previewCommand) ? { command: options.previewCommand } : {}),
    };
    if (!previewAnswers.adapter) previewAnswers = { ...previewAnswers, adapter: "manual" };
    if ((previewAnswers.adapter === "existing_command" || previewAnswers.adapter === "storybook") && !isNonEmptyCommandArray(previewAnswers.command)) {
      previewAnswers = { ...previewAnswers, command: detectedPreview.command ?? ["true"] };
    }

    // Read-only baseline dirtiness check (allows files touched by this onboarding).
    const initialStatus = await runner.run("git", ["status", "--porcelain"], { cwd: root });
    if (initialStatus.code === 0 && !isOnlyOnboardChanges(initialStatus.stdout)) {
      if (!nonInteractive && prompter.confirm && (await prompter.confirm("Working tree has changes unrelated to onboarding. Continue without touching them?", false))) {
        warnings.push("Continued with pre-existing working tree changes; only .factory/project.json and .gitignore are staged.");
      } else if (!dryRun) {
        throw new FactoryError({
          code: "onboard_worktree_dirty",
          message: "Working tree has changes outside .factory/.gitignore/software-factory. Commit or stash them before onboarding.",
        });
      }
    }

    if (!dryRun) {
      await mustRun(runner, "git", ["fetch", "origin", "--prune"], { cwd: root, timeoutMs: 120_000 }, "onboard_git_fetch_failed");
    }

    // GitHub authentication + Project scope.
    const auth = await ghAuthScopes(runner);
    if (!auth.loggedIn) {
      throw new FactoryError({ code: "gh_not_logged_in", message: "Run `gh auth login` before onboarding" });
    }
    if (!auth.hasProjectScope) {
      if (!nonInteractive && !dryRun) {
        const refresh = await prompter.confirm("The gh token lacks the `project` scope needed for GitHub Projects. Run `gh auth refresh -s project` now?", true);
        if (refresh) {
          const code = await interactiveRunner("gh", ["auth", "refresh", "-s", "project"]);
          if (code !== 0) throw new FactoryError({ code: "gh_auth_refresh_failed", message: "gh auth refresh failed" });
          const after = await ghAuthScopes(runner);
          if (!after.hasProjectScope) {
            throw new FactoryError({ code: "gh_project_scope_missing", message: "Token still lacks the `project` scope after refresh" });
          }
        } else {
          throw new FactoryError({ code: "gh_project_scope_missing", message: "GitHub Project access requires `gh auth refresh -s project`" });
        }
      } else if (dryRun) {
        warnings.push("gh token lacks `project` scope; run `gh auth refresh -s project`");
      } else {
        throw new FactoryError({ code: "gh_project_scope_missing", message: "Run `gh auth refresh -s project` before non-interactive onboarding" });
      }
    }

    const repoAccess = await ensureRepositoryAccess(runner, repository);
    const productionBranch = options.production ?? repoAccess.defaultBranch;
    if (productionBranch === testBranch) {
      throw new FactoryError({ code: "config_branches_conflict", message: "Production and test branches must differ" });
    }

    let productionExists = true;
    let testExists = true;
    if (!dryRun) {
      productionExists = await remoteBranchExists(runner, root, productionBranch);
      testExists = await remoteBranchExists(runner, root, testBranch);
      if (!productionExists) {
        throw new FactoryError({
          code: "onboard_production_branch_missing",
          message: `Production branch ${productionBranch} does not exist on origin`,
        });
      }
    }

    let testCreated = false;
    if (!testExists) {
      if (!nonInteractive && !dryRun) {
        const createTest = await prompter.confirm(`Branch ${testBranch} is missing on origin. Create it from ${productionBranch} and push it?`, true);
        if (!createTest) throw new FactoryError({ code: "onboard_test_branch_declined", message: "Cannot onboard without the test branch" });
      }
      if (!dryRun) {
        await mustRun(
          runner,
          "git",
          ["push", "origin", `refs/remotes/origin/${productionBranch}:refs/heads/${testBranch}`],
          { cwd: root, timeoutMs: 120_000 },
          "onboard_test_branch_push_failed",
        );
        testCreated = true;
      }
    }

    const projectTitle = options.projectTitle ?? `${projectName} — Software Factory`;
    let projectNumber = options.githubProject ?? 1;
    if (!dryRun) {
      projectNumber = await resolveGitHubProject(
        runner,
        { owner, ...(options.githubProject !== undefined ? { projectNumber: options.githubProject } : {}), title: projectTitle, nonInteractive },
        (promptText, choices) => prompter.select(promptText, choices),
        nonInteractive ? undefined : (title) => prompter.confirm(`Create GitHub Project "${title}" under ${owner}?`, true),
      );
    } else {
      warnings.push(`Dry run: GitHub Project creation/update skipped (Project #${projectNumber} shown is a placeholder when not supplied)`);
    }

    let statusColumns: StatusColumns | undefined;
    if (!dryRun) {
      let existingMapping: StatusColumns | undefined;
      try {
        const existing = JSON.parse(await readFile(resolve(root, ".factory/project.json"), "utf8")) as {
          project?: { github_project?: { owner?: string; number?: number; status_columns?: StatusColumns } };
        };
        const previous = existing.project?.github_project;
        if (previous?.status_columns && previous.owner === owner && previous.number === projectNumber) {
          existingMapping = previous.status_columns;
        }
      } catch {
        // First onboarding (no file yet) or unreadable previous config: no saved mapping.
      }
      const statusPrompt: StatusColumnPrompter | undefined = nonInteractive
        ? undefined
        : {
            select: (promptText, choices) => prompter.select(promptText, choices),
            input: (question, defaultValue) => prompter.input(question, defaultValue),
          };
      statusColumns = await ensureStatusColumns(runner, owner, projectNumber, {
        ...(options.statusColumns ? { overrides: options.statusColumns } : {}),
        ...(existingMapping ? { existingMapping } : {}),
        interactive: !nonInteractive,
        ...(statusPrompt ? { prompt: statusPrompt } : {}),
      });
    } else {
      warnings.push("Dry run: GitHub Project Status column mapping skipped");
    }

    // Undo factory-only .gitignore dirt from a previous setup run before switching/pulling.
    if (!dryRun) await restoreFactoryOnlyGitignoreChanges(runner, root);

    // Switch to production before writing configuration so commits land on the production branch.
    const currentBranch = (await runner.run("git", ["branch", "--show-current"], { cwd: root })).stdout.trim();
    if (currentBranch !== productionBranch) {
      if (initialStatus.code === 0 && !isOnlyOnboardChanges(initialStatus.stdout)) {
        throw new FactoryError({
          code: "onboard_worktree_dirty",
          message: `Cannot switch to ${productionBranch} with unrelated changes in the working tree`,
        });
      }
      if (!dryRun) {
        if (!nonInteractive && !(await prompter.confirm(`Switch to production branch ${productionBranch}?`, true))) {
          throw new FactoryError({ code: "onboard_switch_declined", message: "Configuration must be written on the production branch" });
        }
        const localExists = await runner.run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${productionBranch}`], { cwd: root });
        if (localExists.code === 0) {
          await mustRun(runner, "git", ["switch", productionBranch], { cwd: root });
        } else {
          await mustRun(runner, "git", ["switch", "--track", "-c", productionBranch, `origin/${productionBranch}`], { cwd: root });
        }
        await mustRun(runner, "git", ["pull", "--ff-only", "origin", productionBranch], { cwd: root, timeoutMs: 120_000 }, "onboard_production_pull_failed");
      }
    } else if (!dryRun && !isOnlyOnboardChanges((await runner.run("git", ["status", "--porcelain"], { cwd: root })).stdout)) {
      throw new FactoryError({
        code: "onboard_worktree_dirty",
        message: "Working tree is not clean on the production branch",
      });
    } else if (!dryRun) {
      await mustRun(runner, "git", ["pull", "--ff-only", "origin", productionBranch], { cwd: root, timeoutMs: 120_000 }, "onboard_production_pull_failed");
    }

    const localPath = resolve(root, ".factory/local.json");
    const projectPath = resolve(root, ".factory/project.json");
    const gitignorePath = resolve(root, ".gitignore");
    let commitSha: string | undefined;
    let committed = false;
    let pushed = false;

    const roles = providerPlan.roles as Record<string, { profile: string; independent_from?: string[] }>;

    if (!dryRun) {
      let existingGitignore = "";
      try {
        existingGitignore = await readFile(gitignorePath, "utf8");
      } catch {
        existingGitignore = "";
      }
      await writeFile(gitignorePath, mergeGitignore(existingGitignore), "utf8");

      const existingLocal = await readLocalConfigOptional(root);
      const mergedCredentials = {
        ...(existingLocal?.credentials ?? {}),
        ...(providerPlan.credentials ?? {}),
      };
      const localConfig: LocalConfig = {
        schema_version: 1,
        ...(existingLocal?.preview ? { preview: existingLocal.preview } : {}),
        providers: {
          default_profile: providerPlan.defaultProfile,
          profiles: {
            ...((existingLocal?.providers?.profiles ?? {}) as Record<string, Profile>),
            ...providerPlan.profiles,
          },
        },
        ...(Object.keys(mergedCredentials).length > 0 ? { credentials: mergedCredentials } : {}),
      };
      await writeLocalConfig(root, localConfig);

      const verification = verificationCommands.map((command, index) => ({ id: `check-${index + 1}`, command }));
      await writeProjectConfiguration(root, {
        id,
        name: projectName,
        repository,
        repositoryRemote,
        githubProject: projectNumber,
        githubProjectOwner: owner,
        ...(statusColumns ? { statusColumns } : {}),
        production: productionBranch,
        test: testBranch,
        preview: previewAnswers,
        verification,
        defaultProfile: providerPlan.defaultProfile,
        roles,
      });

      const wantCommit = nonInteractive ? options.commit !== false : await prompter.confirm("Commit and push .factory/project.json and .gitignore on the production branch?", options.commit !== false);
      if (wantCommit) {
        // Refuse to commit unrelated already-staged files.
        const stagedBefore = (await runner.run("git", ["diff", "--cached", "--name-only"], { cwd: root })).stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        const allowedStaged = new Set([".factory/project.json", ".gitignore"]);
        if (stagedBefore.some((file) => !allowedStaged.has(file))) {
          throw new FactoryError({
            code: "onboard_staged_files_conflict",
            message: `Other files are already staged (${stagedBefore.join(", ")}). Unstage them before onboarding.`,
          });
        }
        await mustRun(runner, "git", ["add", "--", ".factory/project.json", ".gitignore"], { cwd: root });
        const diffCheck = await runner.run("git", ["diff", "--cached", "--quiet", "--", ".factory/project.json", ".gitignore"], { cwd: root });
        if (diffCheck.code !== 0) {
          await mustRun(runner, "git", ["commit", "-m", "chore: configure software factory"], { cwd: root }, "onboard_config_commit_failed");
          committed = true;
        }
        await mustRun(runner, "git", ["push", "origin", `refs/heads/${productionBranch}`], { cwd: root, timeoutMs: 120_000 }, "onboard_config_push_failed");
        pushed = true;
        commitSha = (await runner.run("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
      }
    }

    const profileNames: ProviderBootstrapProfiles = {};
    for (const [profileName, profile] of Object.entries(providerPlan.profiles)) profileNames[profileName] = profile.provider;
    const health = dryRun || options.skipProviderCheck
      ? []
      : await checkProviders(root, env, profileNames);
    const unhealthy = health.filter((entry) => entry.status !== "healthy");
    if (unhealthy.length > 0) {
      throw new FactoryError({
        code: "onboard_provider_unhealthy",
        message: `Provider health check failed for profiles: ${unhealthy.map((entry) => entry.profile).join(", ")}. Complete provider login and rerun onboard.`,
        details: { health },
      });
    }

    const integrations = !dryRun && options.agents && options.agents.length > 0
      ? await installAgentIntegrations({
          projectRoot: root,
          clients: options.agents,
          ...(options.agentCommand ? { command: options.agentCommand } : {}),
          env,
        })
      : undefined;

    const projectConfig = dryRun
      ? undefined
      : (JSON.parse(await readFile(projectPath, "utf8")) as { preview: { adapter: string; url: string } });

    return {
      status: dryRun ? "dry_run" : "configured",
      projectRoot: root,
      repository,
      id,
      branches: { production: productionBranch, test: testBranch, testCreated },
      githubProject: { owner, number: projectNumber, title: projectTitle },
      ...(statusColumns ? { statusColumns } : {}),
      verification: verificationCommands,
      preview: projectConfig
        ? { adapter: projectConfig.preview.adapter, url: projectConfig.preview.url }
        : { adapter: previewAnswers.adapter, url: previewAnswers.url ?? "http://127.0.0.1:3000" },
      providers: { defaultProfile: providerPlan.defaultProfile, roles: providerPlan.roles },
      health,
      files: { project: projectPath, local: localPath, gitignore: gitignorePath },
      commit: { requested: options.commit !== false, created: committed, pushed, ...(commitSha ? { sha: commitSha } : {}) },
      ...(integrations ? { integrations } : {}),
      warnings,
      next: [
        "factory doctor",
        "factory providers --check",
        integrations
          ? "Open your coding agent in this repository and ask it to list the factory tasks, or create and take one through its factory tools"
          : "Install the agent MCP integration: factory agent install --agent claude_code,codex,opencode",
        "Create an issue with acceptance criteria (- [ ] ...), move it to Ready, then ask your agent to take it",
      ],
    };
  } finally {
    if (createdPrompter) prompter.close?.();
  }
}
