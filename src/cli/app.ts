import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Command } from "commander";
import { FactoryError } from "../errors/factory-error.js";
import { DEFAULT_PROJECT_CONFIG } from "../config/defaults.js";
import { resolveProjectConfiguration } from "../config/load.js";
import { inspectDocumentation, installAgentIntegrations, inspectAgentIntegrations, parseAgentClients, runOnboard, writeProjectConfiguration } from "../setup/index.js";
import type { OnboardOptions } from "../setup/index.js";
import type { ProviderKind } from "../setup/provider-bootstrap.js";
import { ProjectService } from "../projects/index.js";
import { StatsService } from "../stats/index.js";
import { GhGitHubProvider } from "../adapters/github/index.js";
import { ProviderRouter, routingConfigFromProject } from "../agents/router.js";
import { bootstrapDocumentation } from "../documentation/index.js";
import { SentryClient, SentryIntakeService, connectSentry, discoverSentry } from "../integrations/sentry/index.js";
import { WorkRepository } from "../persistence/work.js";
import { validateDashboard } from "../ui/index.js";
import { generateDashboard } from "../ui/index.js";
import { GitRepository } from "../git/git-repository.js";
import { executeUiServe } from "./ui-serve-command.js";
import { executeRun, approveLocal } from "./run-command.js";
import { executeWork } from "./work-command.js";
import { executeSyncPass, type WorkerPassResult } from "./worker-command.js";
import { executePrune } from "./prune-command.js";
import {
  executeIntakeApprove,
  executeIntakeDraft,
  executePlanApprove,
  executePlanDraft,
  executePlanPublish,
  executeReady,
  executeResearch,
} from "./pre-run-commands.js";
import { loadConfig, openCliContext, projectRoot, type CliContext, type CliRuntime } from "./runtime.js";
import { executeAnswer, executeQuestionsList } from "./answer-command.js";
import { runMcpServer } from "../mcp/index.js";

export async function runCli(args: string[], runtime: CliRuntime): Promise<number> {
  let commandExitCode = 0;
  const program = new Command();
  program
    .name("factory")
    .description("Personal software factory: deterministic core, versioned skills, human-gated release")
    .version("0.1.0")
    .exitOverride();

  program.command("mcp")
    .description("Serve the local Software Factory MCP tools over stdio for Claude Code, Codex and OpenCode")
    .action(async () => {
      await runMcpServer(runtime);
    });

  program.command("doctor")
    .description("Validate the local factory configuration and database")
    .action(async () => {
      await withContext(runtime, async (context) => {
        const config = await resolveProjectConfiguration(
          JSON.parse(await readFile(resolve(projectRoot(runtime), ".factory/project.json"), "utf8")),
          await readOptionalLocalConfig(runtime),
          { projectRoot: projectRoot(runtime) },
        );
        const documentation = await inspectDocumentation(projectRoot(runtime), {
          user: config.config.documentation.user_path,
          technical: config.config.documentation.technical_path,
          assets: config.config.documentation.assets_path,
          featureMap: config.config.documentation.feature_map,
        });
        const warnings = [...config.warnings];
        if (documentation.userDocuments === 0 || documentation.technicalDocuments === 0) {
          warnings.push("Documentation is incomplete: run `factory docs bootstrap` or add both manuals");
        }
        if (documentation.featureMap === "invalid") warnings.push("The feature map does not satisfy its schema");
        const agents = await inspectAgentIntegrations(projectRoot(runtime));
        if (!agents.some((entry) => entry.configured)) {
          warnings.push("No agent MCP integration is configured: run `factory agent install --agent claude_code,codex,opencode`");
        }
        runtime.stdout(JSON.stringify({
          status: "healthy",
          checks: [
            { id: "config", status: "passed" },
            { id: "database", status: "passed", path: context.paths.database },
          ],
          documentation,
          agentIntegrations: agents,
          warnings,
        }));
      });
    });

  program.command("init")
    .description("Create a default project configuration")
    .requiredOption("--id <id>", "Project identifier")
    .requiredOption("--name <name>", "Project name")
    .requiredOption("--repository <owner/name>", "GitHub repository")
    .requiredOption("--github-project <number>", "GitHub Project number", Number)
    .option("--production <branch>", "Production branch", "master")
    .option("--test <branch>", "Test branch", "test")
    .action(async (options) => {
      const [owner, name] = String(options.repository).split("/");
      if (!owner || !name) throw new FactoryError({ code: "invalid_repository", message: "Repository must use owner/name" });
      const directory = resolve(projectRoot(runtime), ".factory");
      const path = resolve(directory, "project.json");
      await mkdir(directory, { recursive: true });
      try {
        await readFile(path, "utf8");
        throw new FactoryError({ code: "config_already_exists", message: `Configuration already exists: ${path}` });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const config = {
        schema_version: 1,
        project: {
          id: options.id,
          name: options.name,
          repository: { owner, name, remote: `https://github.com/${owner}/${name}` },
          github_project: { owner, number: options.githubProject },
        },
        ...DEFAULT_PROJECT_CONFIG,
        verification: {
          commands: [{
            id: "tests",
            command: "pnpm test",
            stages: ["test_verification", "master_pr"],
            timeout_seconds: 600,
          }],
        },
        branches: {
          ...DEFAULT_PROJECT_CONFIG.branches,
          production: options.production,
          test: options.test,
        },
      };
      await resolveProjectConfiguration(config, undefined, { projectRoot: projectRoot(runtime) });
      await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
      runtime.stdout(JSON.stringify({ created: path }));
    });

  program.command("onboard")
    .description("Guided onboarding: Git branches, GitHub Project, provider profiles, verification and preview")
    .option("--yes", "Non-interactive mode: accept defaults and confirmations")
    .option("--id <id>", "Project identifier")
    .option("--name <name>", "Project display name")
    .option("--repository <owner/name>", "GitHub repository (defaults to origin remote)")
    .option("--github-project <number>", "Existing open GitHub Project number", Number)
    .option("--status-backlog <column>", "Status column name or option ID for the backlog stage")
    .option("--status-ready <column>", "Status column name or option ID for the ready stage")
    .option("--status-in-progress <column>", "Status column name or option ID for the in_progress stage")
    .option("--status-review <column>", "Status column name or option ID for the review stage")
    .option("--status-done <column>", "Status column name or option ID for the done stage")
    .option("--project-title <title>", "Title when creating a new GitHub Project")
    .option("--production <branch>", "Production branch (defaults to repository default branch)")
    .option("--test <branch>", "Test branch (created from production on origin if missing)", "test")
    .option("--provider <provider>", "opencode | claude_code | codex | openrouter", "opencode")
    .option("--model <model>", "Model for the main profile")
    .option("--base-url <url>", "Base URL for OpenAI-compatible/OpenRouter API")
    .option("--credential-env <name>", "Environment variable holding the API key for openrouter profiles")
    .option("--mcp-config <path>", "MCP config file for Claude Code (enables its browser capability)")
    .option("--browser-provider <provider>", "Provider for roles whose capabilities the main provider lacks")
    .option("--browser-model <model>", "Model for the browser-capable fallback profile")
    .option("--browser-base-url <url>", "Base URL for an openrouter browser fallback profile")
    .option("--browser-credential-env <name>", "Environment variable for an openrouter browser fallback profile")
    .option("--verify <command...>", "Verification command(s) validated on the baseline")
    .option("--skip-verify-run", "Do not run verification commands during onboarding")
    .option("--allow-failed-verify", "Allow verification commands that fail on the current baseline")
    .option("--preview-adapter <adapter>", "manual | existing_command | storybook | docker_compose | kubernetes")
    .option("--preview-url <url>", "Preview URL")
    .option("--preview-command <arg...>", "Command for existing_command/storybook preview")
    .option("--no-commit", "Do not commit and push .factory/project.json and .gitignore")
    .option("--skip-provider-check", "Skip post-configuration provider health checks")
    .option("--agent <clients>", "Install the factory MCP integration for agents: claude_code, codex, opencode (comma-separated)")
    .option("--dry-run", "Detect and report the plan without mutating files, containers or GitHub")
    .action(async (options) => {
      const agents = parseAgentClients(options.agent as string | undefined);
      const onboardOptions: OnboardOptions = {
        projectRoot: projectRoot(runtime),
        yes: Boolean(options.yes),
        dryRun: Boolean(options.dryRun),
        test: options.test as string,
        provider: options.provider as ProviderKind,
        ...(agents.length > 0 ? { agents } : {}),
        ...(options.id ? { id: options.id as string } : {}),
        ...(options.name ? { name: options.name as string } : {}),
        ...(options.repository ? { repository: options.repository as string } : {}),
        ...(options.githubProject ? { githubProject: options.githubProject as number } : {}),
        ...(options.statusBacklog || options.statusReady || options.statusInProgress || options.statusReview || options.statusDone
          ? {
              statusColumns: {
                ...(options.statusBacklog ? { backlog: options.statusBacklog as string } : {}),
                ...(options.statusReady ? { ready: options.statusReady as string } : {}),
                ...(options.statusInProgress ? { in_progress: options.statusInProgress as string } : {}),
                ...(options.statusReview ? { review: options.statusReview as string } : {}),
                ...(options.statusDone ? { done: options.statusDone as string } : {}),
              },
            }
          : {}),
        ...(options.projectTitle ? { projectTitle: options.projectTitle as string } : {}),
        ...(options.production ? { production: options.production as string } : {}),
        ...(options.model ? { model: options.model as string } : {}),
        ...(options.baseUrl ? { baseUrl: options.baseUrl as string } : {}),
        ...(options.credentialEnv ? { credentialEnv: options.credentialEnv as string } : {}),
        ...(options.mcpConfig ? { mcpConfig: options.mcpConfig as string } : {}),
        ...(options.browserProvider ? { browserProvider: options.browserProvider as ProviderKind } : {}),
        ...(options.browserModel ? { browserModel: options.browserModel as string } : {}),
        ...(options.browserBaseUrl ? { browserBaseUrl: options.browserBaseUrl as string } : {}),
        ...(options.browserCredentialEnv ? { browserCredentialEnv: options.browserCredentialEnv as string } : {}),
        ...(options.verify ? { verify: options.verify as string[] } : {}),
        ...(options.skipVerifyRun ? { skipVerifyRun: true } : {}),
        ...(options.allowFailedVerify ? { allowFailedVerify: true } : {}),
        ...(options.previewAdapter ? { previewAdapter: options.previewAdapter as NonNullable<OnboardOptions["previewAdapter"]> } : {}),
        ...(options.previewUrl ? { previewUrl: options.previewUrl as string } : {}),
        ...(options.previewCommand ? { previewCommand: options.previewCommand as string[] } : {}),
        ...(options.commit === false ? { commit: false } : {}),
        ...(options.skipProviderCheck ? { skipProviderCheck: true } : {}),
      };
      const result = await runOnboard(onboardOptions, { env: runtime.env });
      if (result.status !== "dry_run") {
        await withContext(runtime, async (context) => {
          const loaded = await loadConfig(runtime);
          const config = loaded.config;
          new ProjectService(context.database).register({
            id: config.project.id,
            name: config.project.name,
            repositoryOwner: config.project.repository.owner,
            repositoryName: config.project.repository.name,
            repositoryRemote: config.project.repository.remote,
            githubProjectOwner: config.project.github_project.owner,
            githubProjectNumber: config.project.github_project.number,
            config,
            configHash: loaded.configHash,
          });
        });
      }
      runtime.stdout(JSON.stringify(result));
    });

  program.command("setup")
    .description("Create or update the validated project configuration")
    .option("--id <id>", "Project identifier")
    .option("--name <name>", "Project name")
    .option("--repository <owner/name>", "GitHub repository")
    .option("--github-project <number>", "GitHub Project number", Number)
    .option("--production <branch>", "Production branch", "master")
    .option("--test <branch>", "Test branch", "test")
    .option("--test-pr <mode>", "Pull request toward the test branch: on or off", "on")
    .option("--preview-adapter <adapter>", "manual | existing_command | docker_compose | kubernetes | storybook", "manual")
    .option("--preview-url <url>", "Preview URL", "http://127.0.0.1:3000")
    .option("--preview-health-path <path>", "Healthcheck path", "/")
    .option("--preview-command <arg...>", "Command for existing_command or storybook")
    .option("--preview-service <service>", "Compose service")
    .option("--preview-compose-file <file>", "Compose file")
    .option("--preview-context <context>", "Kubernetes context")
    .option("--preview-namespace <namespace>", "Kubernetes namespace")
    .option("--preview-up <arg...>", "kubectl arguments that apply the preview")
    .option("--preview-down <arg...>", "kubectl arguments that remove the preview")
    .option("--docs-language <language>", "Documentation language", "en")
    .option("--verify <command...>", "Verification command")
    .option("--agent <clients>", "Install the factory MCP integration for agents: claude_code, codex, opencode (comma-separated)")
    .option("--show", "Print the current configuration without writing")
    .action(async (options) => {
      if (options.show) {
        const config = await resolveProjectConfiguration(
          JSON.parse(await readFile(resolve(projectRoot(runtime), ".factory/project.json"), "utf8")),
          await readOptionalLocalConfig(runtime),
          { projectRoot: projectRoot(runtime) },
        );
        runtime.stdout(JSON.stringify({
          project: config.config.project,
          branches: config.config.branches,
          testIntegration: config.config.test_integration,
          preview: { adapter: config.config.preview.adapter, url: config.config.preview.url },
          documentation: config.config.documentation,
          verification: config.config.verification.commands,
          configHash: config.configHash,
        }));
        return;
      }
      if (!options.id || !options.name || !options.repository || !options.githubProject) {
        throw new FactoryError({ code: "setup_incomplete", message: "setup needs --id, --name, --repository and --github-project" });
      }
      const result = await writeProjectConfiguration(projectRoot(runtime), {
        id: options.id,
        name: options.name,
        repository: options.repository,
        githubProject: options.githubProject,
        production: options.production,
        test: options.test,
        testPullRequest: options.testPr !== "off",
        preview: {
          adapter: options.previewAdapter,
          url: options.previewUrl,
          healthPath: options.previewHealthPath,
          ...(options.previewCommand ? { command: options.previewCommand } : {}),
          ...(options.previewService ? { service: options.previewService } : {}),
          ...(options.previewComposeFile ? { composeFile: options.previewComposeFile } : {}),
          ...(options.previewContext ? { context: options.previewContext } : {}),
          ...(options.previewNamespace ? { namespace: options.previewNamespace } : {}),
          ...(options.previewUp ? { upCommand: options.previewUp } : {}),
          ...(options.previewDown ? { downCommand: options.previewDown } : {}),
        },
        documentation: { language: options.docsLanguage },
        verification: (options.verify ?? []).map((command: string) => ({ command })),
      });
      const sentry = await autoConnectSentry(runtime);
      const agentClients = parseAgentClients(options.agent as string | undefined);
      const integrations = agentClients.length > 0
        ? await installAgentIntegrations({
            projectRoot: projectRoot(runtime),
            clients: agentClients,
            env: runtime.env,
          })
        : undefined;
      let configHash = result.configHash;
      await withContext(runtime, async (context) => {
        const loaded = await loadConfig(runtime);
        configHash = loaded.configHash;
        const config = loaded.config;
        new ProjectService(context.database).register({
          id: config.project.id,
          name: config.project.name,
          repositoryOwner: config.project.repository.owner,
          repositoryName: config.project.repository.name,
          repositoryRemote: config.project.repository.remote,
          githubProjectOwner: config.project.github_project.owner,
          githubProjectNumber: config.project.github_project.number,
          config,
          configHash: loaded.configHash,
        });
      });
      runtime.stdout(JSON.stringify({
        path: result.path,
        ...(result.backup ? { backup: result.backup } : {}),
        configHash,
        ...(sentry ? { sentry } : {}),
        ...(integrations ? { integrations } : {}),
      }));
    });

  const agent = program.command("agent").description("Install the factory MCP integration into coding agents");
  agent.command("install")
    .description("Write project-local MCP config and instructions for Claude Code, Codex or OpenCode")
    .option("--agent <clients>", "claude_code, codex, opencode (comma-separated)")
    .action(async (options) => {
      const clients = parseAgentClients(options.agent as string | undefined);
      if (clients.length === 0) {
        throw new FactoryError({
          code: "agent_client_missing",
          message: "agent install needs --agent claude_code,codex,opencode",
        });
      }
      const result = await installAgentIntegrations({
        projectRoot: projectRoot(runtime),
        clients,
        env: runtime.env,
      });
      runtime.stdout(JSON.stringify(result));
    });

  const docs = program.command("docs").description("Documentation operations");
  docs.command("bootstrap")
    .description("Create or align the project documentation on a branch and open a pull request")
    .option("--url <url>", "Preview URL the documentation roles observe")
    .option("--max-rounds <number>", "Maximum documentation rounds", Number)
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const loaded = await loadConfig(runtime);
        const config = loaded.config;
        if (!context.repository.getProject(config.project.id)) {
          context.repository.createProject({
            id: config.project.id,
            name: config.project.name,
            repositoryOwner: config.project.repository.owner,
            repositoryName: config.project.repository.name,
            repositoryRemote: config.project.repository.remote,
            githubProjectOwner: config.project.github_project.owner,
            githubProjectNumber: config.project.github_project.number,
            config,
            configHash: loaded.configHash,
          });
        }
        // Documentation roles are routed like every other role; each provider keeps its own model.
        const router = new ProviderRouter(routingConfigFromProject(config), {
          env: runtime.env,
          credentials: config.credentials ?? {},
          ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
        });
        const userRoute = router.route("docs_user");
        const technicalRoute = router.route("docs_technical");
        const reviewRoute = router.route("docs_review");
        const github = new GhGitHubProvider({
          repository: `${config.project.repository.owner}/${config.project.repository.name}`,
          owner: config.project.github_project.owner,
          projectNumber: config.project.github_project.number,
          testBranch: config.branches.test,
          ...(config.project.github_project.status_columns ? { statusColumns: config.project.github_project.status_columns } : {}),
        });
        const result = await bootstrapDocumentation({
          database: context.database,
          projectId: config.project.id,
          projectRoot: projectRoot(runtime),
          productionBranch: config.branches.production,
          paths: {
            user: config.documentation.user_path,
            technical: config.documentation.technical_path,
            assets: config.documentation.assets_path,
            featureMap: config.documentation.feature_map,
          },
          project: {
            id: config.project.id,
            name: config.project.name,
            repository: config.project.repository,
          },
          workItem: { id: "docs-bootstrap", github_issue_number: null, title: "Documentation bootstrap", body: "", acceptance_criteria: [] },
          previewUrl: options.url ?? config.preview.url,
          providers: { user: userRoute.provider, technical: technicalRoute.provider, review: reviewRoute.provider },
          github,
          ...(options.maxRounds ? { maxRounds: options.maxRounds } : {}),
        });
        runtime.stdout(JSON.stringify({
          status: result.status,
          branch: result.branch,
          ...(result.prUrl ? { prUrl: result.prUrl } : {}),
          reasons: result.result?.reasons ?? [],
        }));
      });
    });

  program.command("providers")
    .description("Show which provider and model every role is routed to")
    .option("--check", "Run a health check on every routed provider")
    .action(async (options) => {
      const loaded = await loadConfig(runtime);
      const router = new ProviderRouter(routingConfigFromProject(loaded.config), {
        env: runtime.env,
        credentials: loaded.config.credentials ?? {},
        ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
      });
      const routes = router.describe();
      if (!options.check) {
        runtime.stdout(JSON.stringify({ routes }));
        return;
      }
      const health = [];
      const byProfile = new Map<string, Awaited<ReturnType<ReturnType<ProviderRouter["route"]>["provider"]["healthCheck"]>>>();
      for (const route of routes) {
        // Always resolve the role route (enforces independence gates), but health-check each profile once.
        const provider = router.route(route.role).provider;
        let result = byProfile.get(route.profile);
        if (!result) {
          result = await provider.healthCheck();
          byProfile.set(route.profile, result);
        }
        health.push({ role: route.role, profile: route.profile, provider: route.provider, model: route.model, status: result.status, checks: result.checks });
      }
      runtime.stdout(JSON.stringify({ routes, health }));
    });

  const ui = program.command("ui").description("Optional per-user dashboard over the Core API");
  ui.command("generate")
    .description("Generate or refine the personal dashboard through the routed UI role")
    .requiredOption("--theme <theme>", "Presentation theme the user asked for (changes no data or endpoint)")
    .option("--title <title>", "Dashboard title")
    .option("--root <dir>", "Dashboard directory relative to the project", ".factory/ui")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const { config, configHash } = await loadConfig(runtime);
        const workspace = projectRoot(runtime);
        new ProjectService(context.database).register({
          id: config.project.id,
          name: config.project.name,
          repositoryOwner: config.project.repository.owner,
          repositoryName: config.project.repository.name,
          repositoryRemote: config.project.repository.remote,
          githubProjectOwner: config.project.github_project.owner,
          githubProjectNumber: config.project.github_project.number,
          config,
          configHash,
        });
        const router = new ProviderRouter(routingConfigFromProject(config), {
          env: runtime.env,
          credentials: config.credentials ?? {},
          ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
        });
        const route = router.route("ui");
        const headSha = await new GitRepository({ repositoryPath: workspace }).currentHead(workspace);
        const generated = await generateDashboard({
          database: context.database,
          projectId: config.project.id,
          projectRoot: workspace,
          headSha,
          project: { id: config.project.id, name: config.project.name, repository: config.project.repository },
          provider: route.provider,
          model: route.model,
          theme: options.theme as string,
          ...(options.title ? { title: options.title as string } : {}),
          rootRelative: options.root as string,
        });
        runtime.stdout(JSON.stringify({
          root: generated.root,
          result: generated.result,
          dashboard: { files: generated.dashboard.files, endpoints: generated.dashboard.endpoints },
        }));
      });
    });

  ui.command("validate")
    .description("Check that a generated dashboard only calls the Core API")
    .option("--root <dir>", "Dashboard directory", ".factory/ui")
    .action(async (options) => {
      const report = await validateDashboard(resolve(projectRoot(runtime), options.root));
      runtime.stdout(JSON.stringify(report));
      if (report.violations.length > 0) {
        throw new FactoryError({
          code: "dashboard_invalid",
          message: `The dashboard has ${report.violations.length} violation(s)`,
          details: { violations: report.violations },
        });
      }
    });

  ui.command("serve")
    .description("Serve the optional Core API and question panel on localhost (no background worker)")
    .option("--root <dir>", "Dashboard directory", ".factory/ui")
    .option("--port <number>", "Port on 127.0.0.1", Number, 4317)
    .option("--read-only", "Do not expose run actions")
    .action(async (options) => {
      const context = await openCliContext(runtime, { lock: false });
      try {
        await executeUiServe(runtime, context, {
          root: resolve(projectRoot(runtime), options.root),
          port: options.port as number,
          readOnly: Boolean(options.readOnly),
          ...(runtime.abortSignal ? { signal: runtime.abortSignal } : {}),
        }, {
          onStarted: ({ url, dashboardFiles, endpoints }) => {
            runtime.stdout(JSON.stringify({
              url,
              dashboard: endpoints.length > 0 || dashboardFiles > 0 ? { files: dashboardFiles, endpoints } : null,
              actions: options.readOnly ? [] : ["approve-local", "answer", "pause", "resume"],
            }));
          },
        });
      } finally {
        context.database.close();
        await context.release();
      }
    });

  const sentry = program.command("sentry").description("Sentry integration");
  sentry.command("connect")
    .description("Connect Sentry, discovering the organization and project from the token")
    .option("--token-env <name>", "Environment variable holding the Sentry token", "SENTRY_AUTH_TOKEN")
    .option("--organization <slug>", "Organization slug; discovered when omitted")
    .option("--project <slug>", "Project slug; discovered when omitted")
    .option("--environment <name>", "Sentry environment", "production")
    .option("--host <url>", "Sentry host", "https://sentry.io")
    .option("--destination <where>", "triage | backlog | review_only", "triage")
    .action(async (options) => {
      const token = runtime.env[options.tokenEnv];
      if (!token) {
        throw new FactoryError({ code: "sentry_credential_missing", message: `${options.tokenEnv} is not set` });
      }
      const client = new SentryClient({
        token,
        host: options.host,
        ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
      });
      let organization = options.organization as string | undefined;
      let project = options.project as string | undefined;
      if (!organization || !project) {
        const discovery = await discoverSentry(client);
        if (discovery.status !== "connected" || !discovery.suggestion) {
          throw new FactoryError({
            code: discovery.status === "needs_choice" ? "sentry_choice_required" : "sentry_unavailable",
            message: discovery.status === "needs_choice"
              ? "The token sees more than one organization or project; pass --organization and --project"
              : `Sentry could not be reached: ${discovery.detail ?? "unknown reason"}`,
            details: { organizations: discovery.organizations, projects: discovery.projects },
          });
        }
        organization = discovery.suggestion.organization;
        project = discovery.suggestion.project;
      }
      const result = await connectSentry({
        projectRoot: projectRoot(runtime),
        organization,
        project,
        host: options.host,
        environment: options.environment,
        tokenEnv: options.tokenEnv,
        intake: { destination: options.destination },
      });
      runtime.stdout(JSON.stringify({
        status: "connected",
        organization,
        project,
        projectPath: result.projectPath,
        localPath: result.localPath,
      }));
    });

  sentry.command("issues")
    .description("Import eligible Sentry issues as draft work items")
    .option("--limit <number>", "Maximum number of issues to read", Number, 25)
    .option("--query <query>", "Sentry query", "is:unresolved")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const { config, configHash } = await loadConfig(runtime);
        const integration = config.integrations.sentry;
        if (!integration?.enabled) {
          throw new FactoryError({ code: "sentry_not_connected", message: "Run factory sentry connect first" });
        }
        const credential = config.credentials?.[integration.credential_ref];
        const token = credential?.type === "env" && credential.name ? runtime.env[credential.name] : undefined;
        if (!token) {
          throw new FactoryError({
            code: "sentry_credential_missing",
            message: `The credential ${integration.credential_ref} has no token in the environment`,
          });
        }
        ensureProject(context, config, configHash);
        const client = new SentryClient({
          token,
          host: integration.host,
          ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
        });
        const issues = await client.listIssues({
          organization: integration.organization,
          project: integration.project,
          environment: integration.environment,
          query: options.query,
          limit: options.limit,
        });
        const result = new SentryIntakeService(new WorkRepository(context.database)).import({
          projectId: config.project.id,
          issues,
          policy: integration.intake,
        });
        runtime.stdout(JSON.stringify({
          read: issues.length,
          created: result.created.map((item) => ({ id: item.id, title: item.title })),
          skipped: result.skipped.map((decision) => ({ shortId: decision.issue.shortId, reason: decision.reason })),
        }));
      });
    });

  const remoteOps = program.command("remote-ops").description("Inspect and recover failed or uncertain remote operations");
  remoteOps.command("list")
    .description("List recorded remote operations")
    .option("--run <runId>", "Only operations of this run")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        runtime.stdout(JSON.stringify({
          operations: context.repository.listRemoteOperations(options.run ? { runId: options.run as string } : {}),
        }));
      });
    });
  remoteOps.command("reconcile")
    .description("Check GitHub for the marker of an in-flight or unknown operation and confirm it when found")
    .option("--run <runId>", "Only operations of this run")
    .option("--key <idempotencyKey>", "Only this operation")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const { config } = await loadConfig(runtime);
        const github = new GhGitHubProvider({
          repository: `${config.project.repository.owner}/${config.project.repository.name}`,
          owner: config.project.github_project.owner,
          projectNumber: config.project.github_project.number,
          testBranch: config.branches.test,
          ...(config.project.github_project.status_columns ? { statusColumns: config.project.github_project.status_columns } : {}),
        });
        const operations = context.repository
          .listRemoteOperations(options.run ? { runId: options.run as string } : {})
          .filter((operation) => operation.state !== "confirmed" && (!options.key || operation.idempotencyKey === options.key));
        const reconciled = [];
        for (const operation of operations) {
          const outcome = await github.reconcileOperation(operation.idempotencyKey);
          if (outcome.state === "confirmed") {
            const result = outcome.result as { number?: number } | undefined;
            const reference = result?.number === undefined ? undefined : String(result.number);
            context.repository.setRemoteOperationState({
              idempotencyKey: operation.idempotencyKey,
              state: "confirmed",
              ...(reference ? { remoteReference: reference } : {}),
            });
            reconciled.push({ key: operation.idempotencyKey, previous: operation.state, state: "confirmed", ...(reference ? { remoteReference: reference } : {}) });
          } else {
            context.repository.setRemoteOperationState({
              idempotencyKey: operation.idempotencyKey,
              state: "unknown",
              ...(outcome.error ? { error: outcome.error } : {}),
            });
            reconciled.push({ key: operation.idempotencyKey, previous: operation.state, state: "unknown", ...(outcome.error ? { error: outcome.error } : {}) });
          }
        }
        runtime.stdout(JSON.stringify({ reconciled }));
      });
    });
  remoteOps.command("retry")
    .description("Discard a known-failed operation so the next work run can plan it again")
    .requiredOption("--key <idempotencyKey>", "Operation idempotency key")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        context.repository.deleteFailedRemoteOperation(options.key as string);
        runtime.stdout(JSON.stringify({ retried: options.key }));
      });
    });

  program.command("start")
    .description("Initialize the local Core and run migrations")
    .action(async () => {
      await withContext(runtime, async (context) => {
        runtime.stdout(JSON.stringify({ status: "ready", database: context.paths.database }));
      });
    });

  program.command("status")
    .description("List runs without changing their state")
    .option("--all", "Show runs of every registered project")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const projectId = options.all ? null : await currentProjectId(runtime);
        const runs = projectId
          ? context.database.prepare("SELECT id, work_item_id, state, head_sha, resume_state, created_at, completed_at FROM runs WHERE project_id = ? ORDER BY created_at").all(projectId)
          : context.database.prepare("SELECT id, work_item_id, state, head_sha, resume_state, created_at, completed_at FROM runs ORDER BY created_at").all();
        runtime.stdout(JSON.stringify({ ...(projectId ? { project: projectId } : {}), runs }));
      });
    });

  program.command("projects")
    .description("List the registered projects")
    .action(async () => {
      await withContext(runtime, async (context) => {
        runtime.stdout(JSON.stringify({ projects: new ProjectService(context.database).list() }));
      });
    });

  program.command("stats")
    .description("Show run, attempt, finding and usage statistics")
    .option("--all", "Include every registered project")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const projectId = options.all ? null : await currentProjectId(runtime);
        runtime.stdout(JSON.stringify(new StatsService(context.database).forProject(projectId)));
      });
    });

  const intake = program.command("intake").description("Turn a request into a reviewable draft issue");
  intake.command("draft")
    .description("Run the intake role; it never creates a GitHub issue")
    .requiredOption("--request <text>", "The user request")
    .option("--title <title>", "Draft title")
    .option("--work-item <id>", "Update an existing draft work item")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const result = await executeIntakeDraft(context, {
          request: options.request as string,
          ...(options.title ? { title: options.title as string } : {}),
          ...(options.workItem ? { workItemId: options.workItem as string } : {}),
        });
        runtime.stdout(JSON.stringify(result));
      });
    });
  intake.command("approve")
    .description("Create the GitHub issue of a draft after explicit human approval")
    .requiredOption("--work-item <id>", "Draft work item id")
    .option("--label <label...>", "Issue labels")
    .option("--backlog-status <status>", "Factory stage for new issues (backlog, ready, in_progress, review, done)", "backlog")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const workItem = await executeIntakeApprove(context, {
          workItemId: options.workItem as string,
          ...(options.label ? { labels: options.label as string[] } : {}),
          ...(options.backlogStatus ? { backlogStatus: options.backlogStatus as string } : {}),
        });
        runtime.stdout(JSON.stringify({ workItem }));
      });
    });

  const plan = program.command("plan").description("Draft, approve and publish a vertical-slice plan");
  plan.command("draft")
    .description("Run the planning role and store a draft plan")
    .requiredOption("--request <text>", "Planning request")
    .option("--source-work-item <id>", "Work item that originated the plan")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const record = await executePlanDraft(context, {
          request: options.request as string,
          ...(options.sourceWorkItem ? { sourceWorkItemId: options.sourceWorkItem as string } : {}),
        });
        runtime.stdout(JSON.stringify(record));
      });
    });
  plan.command("approve")
    .description("Approve a draft plan so its tickets can be published")
    .requiredOption("--plan <id>", "Plan id")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        runtime.stdout(JSON.stringify(executePlanApprove(context, options.plan as string)));
      });
    });
  plan.command("publish")
    .description("Publish an approved plan as GitHub issues in the Backlog column; never authorizes Ready")
    .requiredOption("--plan <id>", "Plan id")
    .option("--label <label...>", "Issue labels")
    .option("--backlog-status <status>", "Factory stage for new issues (backlog, ready, in_progress, review, done)", "backlog")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const published = await executePlanPublish(context, {
          planId: options.plan as string,
          ...(options.label ? { labels: options.label as string[] } : {}),
          ...(options.backlogStatus ? { backlogStatus: options.backlogStatus as string } : {}),
        });
        runtime.stdout(JSON.stringify({ published }));
      });
    });

  program.command("research")
    .description("Run the documentation research role; every guidance must cite a recorded source")
    .requiredOption("--question <question>", "Documentation question")
    .option("--work-item <id>", "Work item the question belongs to")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const result = await executeResearch(context, {
          question: options.question as string,
          ...(options.workItem ? { workItemId: options.workItem as string } : {}),
        });
        runtime.stdout(JSON.stringify(result));
      });
    });

  program.command("ready")
    .description("Explicitly authorize a work item as Ready and move its card to the Ready column")
    .option("--work-item <id>", "Work item id")
    .option("--issue <number>", "GitHub issue number", Number)
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const workItem = await executeReady(context, {
          ...(options.workItem ? { workItemId: options.workItem as string } : {}),
          ...(options.issue === undefined ? {} : { issue: options.issue as number }),
        });
        runtime.stdout(JSON.stringify({ workItem }));
      });
    });

  program.command("work")
    .description("Start or continue a real run on the deterministic lanes with the routed providers")
    .option("--issue <number>", "GitHub issue to work on", Number)
    .option("--run <runId>", "Continue an existing run")
    .option("--title <title>", "Work item title when the issue is not imported yet")
    .option("--body <body>", "Work item description")
    .option("--accept <criterion...>", "Acceptance criteria")
    .option("--authorize", "Authorize the work item as Ready (human decision)")
    .option("--confirm-preview", "Confirm that the environment serves the worktree (human decision)")
    .option("--actor <actorId>", "Human actor recorded when a production merge is observed", "cli-user")
    .option("--max-steps <number>", "Maximum lane steps", Number)
    .option("--interactive", "Prompt for clarification answers in this terminal when questions arise")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const result = await executeWork(context, {
          ...(options.issue === undefined ? {} : { issue: options.issue as number }),
          ...(options.run ? { runId: options.run as string } : {}),
          ...(options.title ? { title: options.title as string } : {}),
          ...(options.body ? { body: options.body as string } : {}),
          ...(options.accept ? { accept: options.accept as string[] } : {}),
          authorize: Boolean(options.authorize),
          confirmPreview: Boolean(options.confirmPreview),
          actor: options.actor as string,
          ...(options.maxSteps ? { maxSteps: options.maxSteps as number } : {}),
          interactive: Boolean(options.interactive),
        });
        runtime.stdout(JSON.stringify(result));
        // A failed run must be detectable by scripts; human gates and waiting stays 0.
        if (result.stop === "failed") commandExitCode = 1;
      });
    });

  program.command("questions")
    .description("List human question batches currently open on this PC (inbox)")
    .option("--all", "Include batches of all registered projects")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        runtime.stdout(JSON.stringify({ questions: executeQuestionsList(context, options.all ? null : (await currentProjectId(runtime))) }));
      });
    });

  program.command("answer")
    .description("Answer open clarification questions and resume the run (unless --save-only)")
    .option("--run <runId>", "Run whose open question batch should be answered")
    .option("--request <id>", "Specific question batch id (required for intake batches)")
    .option("--answer <value...>", "Answers as questionId=value (or positional in question order)")
    .option("--actor <actorId>", "Human actor id recorded on answers", "cli-user")
    .option("--save-only", "Only save the answers; let a worker resume the run later")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const result = await executeAnswer(context, {
          ...(options.run ? { runId: options.run as string } : {}),
          ...(options.request ? { requestId: options.request as string } : {}),
          ...(options.answer ? { answers: options.answer as string[] } : {}),
          actor: options.actor as string,
          noRun: Boolean(options.saveOnly),
        });
        runtime.stdout(JSON.stringify(result));
      });
    });

  program.command("sync")
    .description("Reconcile submitted answers and merged production pull requests; never starts tasks from Ready")
    .option("--every <seconds>", "Keep reconciling passes with this pause (default: one pass)", Number)
    .action(async (options) => {
      const pass = async (): Promise<WorkerPassResult> => {
        let output: WorkerPassResult | undefined;
        await withContext(runtime, async (context) => {
          output = await executeSyncPass(context);
        });
        return output!;
      };
      if (!options.every) {
        runtime.stdout(JSON.stringify(await pass()));
        return;
      }
      let stopping = false;
      const stop = (): void => {
        stopping = true;
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      let iteration = 0;
      while (!stopping) {
        const result = await pass();
        iteration += 1;
        runtime.stdout(JSON.stringify({ pass: iteration, ...result }));
        if (stopping) break;
        await new Promise<void>((resolveWait) => setTimeout(resolveWait, Math.max(1, options.every as number) * 1000));
      }
    });

  program.command("run")
    .description("Deprecated M1 stub run with deterministic stub skills; use work for real runs")
    .requiredOption("--issue <number>", "Issue number", Number)
    .option("--title <title>", "Issue title")
    .option("--body <body>", "Issue body", "")
    .option("--accept <criterion...>", "Acceptance criteria")
    .option("--preview-ready", "Confirm the preview after a successful healthcheck")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const run = await executeRun(context, {
          issue: options.issue,
          ...(options.title ? { title: options.title } : {}),
          body: options.body,
          ...(options.accept ? { accept: options.accept } : {}),
          previewReady: Boolean(options.previewReady),
        });
        runtime.stdout(JSON.stringify({ id: run.id, state: run.state, headSha: run.headSha }));
      });
    });

  program.command("approve-local")
    .description("Approve the currently prepared local preview")
    .requiredOption("--run <runId>", "Run identifier")
    .option("--actor <actorId>", "Human actor identifier", "cli-user")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        const run = await approveLocal(context, options.run, options.actor);
        runtime.stdout(JSON.stringify({ id: run.id, state: run.state }));
      });
    });

  program.command("pause")
    .description("Pause a run without losing its resume state")
    .requiredOption("--run <runId>", "Run identifier")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        runtime.stdout(JSON.stringify(context.workflow.pause(options.run)));
      });
    });

  program.command("resume")
    .description("Resume a paused run")
    .requiredOption("--run <runId>", "Run identifier")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        runtime.stdout(JSON.stringify(context.workflow.resume(options.run)));
      });
    });

  program.command("stop")
    .description("Stop new work while preserving run state and history")
    .requiredOption("--run <runId>", "Run identifier")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        runtime.stdout(JSON.stringify(context.workflow.pause(options.run, "stop requested")));
      });
    });

  program.command("prune")
    .description("Remove feature worktrees and scratch directories of terminal runs")
    .option("--run <runId>", "Only this terminal run")
    .action(async (options) => {
      await withContext(runtime, async (context) => {
        runtime.stdout(JSON.stringify(await executePrune(context, options.run ? { runId: options.run as string } : {})));
      });
    });

  try {
    await program.parseAsync(["node", "factory", ...args]);
    return commandExitCode;
  } catch (error) {
    const commanderCode = (error as { code?: string }).code;
    if (commanderCode === "commander.helpDisplayed" || commanderCode === "commander.version") return 0;
    const code = error instanceof FactoryError ? error.code : "cli_error";
    runtime.stderr(JSON.stringify({ error: code, message: error instanceof Error ? error.message : String(error) }));
    return 1;
  }
}

async function withContext(runtime: CliRuntime, action: (context: CliContext) => Promise<void>): Promise<void> {
  const context = await openCliContext(runtime);
  try {
    await action(context);
  } finally {
    try {
      context.database.close();
    } finally {
      await context.release();
    }
  }
}

async function readOptionalLocalConfig(runtime: CliRuntime): Promise<unknown> {
  try {
    return JSON.parse(await readFile(resolve(projectRoot(runtime), ".factory/local.json"), "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Project id of the configuration in the current directory, or null when there is none. */
async function currentProjectId(runtime: CliRuntime): Promise<string | null> {
  try {
    return (await loadConfig(runtime)).config.project.id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Registers the project of the current directory when the database does not know it yet. */
function ensureProject(context: CliContext, config: Awaited<ReturnType<typeof loadConfig>>["config"], configHash: string): void {
  if (context.repository.getProject(config.project.id)) return;
  context.repository.createProject({
    id: config.project.id,
    name: config.project.name,
    repositoryOwner: config.project.repository.owner,
    repositoryName: config.project.repository.name,
    repositoryRemote: config.project.repository.remote,
    githubProjectOwner: config.project.github_project.owner,
    githubProjectNumber: config.project.github_project.number,
    config,
    configHash,
  });
}

/**
 * Connects Sentry during setup when a token is available. It never fails setup: an
 * unreachable Sentry or an ambiguous token is reported, not raised.
 */
async function autoConnectSentry(runtime: CliRuntime): Promise<Record<string, unknown> | undefined> {
  const tokenEnv = "SENTRY_AUTH_TOKEN";
  const token = runtime.env[tokenEnv];
  if (!token) return undefined;
  try {
    const client = new SentryClient({ token, ...(runtime.fetch ? { fetch: runtime.fetch } : {}) });
    const discovery = await discoverSentry(client);
    if (discovery.status !== "connected" || !discovery.suggestion) {
      return {
        status: discovery.status,
        organizations: discovery.organizations,
        ...(discovery.detail ? { detail: discovery.detail } : {}),
      };
    }
    const connected = await connectSentry({
      projectRoot: projectRoot(runtime),
      organization: discovery.suggestion.organization,
      project: discovery.suggestion.project,
      tokenEnv,
    });
    return {
      status: "connected",
      organization: discovery.suggestion.organization,
      project: discovery.suggestion.project,
      projectPath: connected.projectPath,
    };
  } catch (error) {
    return { status: "unavailable", detail: error instanceof Error ? error.message : String(error) };
  }
}
