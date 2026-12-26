import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { GhGitHubProvider } from "../adapters/github/gh-provider.js";
import type { GitHubReader, GitHubWriter } from "../adapters/github/types.js";
import { ProviderRouter, routingConfigFromProject, type ProviderFactory } from "../agents/router.js";
import { BuildService } from "../build/build-service.js";
import { hashConfiguration } from "../config/hash.js";
import type { ResolvedProjectConfig } from "../config/load.js";
import { DocumentationService } from "../documentation/documentation-service.js";
import { createEnvironment } from "../environments/registry.js";
import { HumanGateService } from "../environments/human-gate-service.js";
import { PreviewService } from "../environments/preview-service.js";
import type { EnvironmentProvider } from "../environments/provider.js";
import { FactoryError } from "../errors/factory-error.js";
import { AnalysisService } from "../analysis/index.js";
import { runRemoteOperation } from "../remote/operations.js";
import { ReleaseService } from "../gates/release-service.js";
import { DocumentationReviewGate } from "../gates/documentation-review-gate.js";
import { RepositoryDocumentationGate } from "../gates/repository-documentation-gate.js";
import type { DocumentationVerifier } from "../gates/documentation.js";
import { VerificationRunner } from "../gates/verification.js";
import { GitRepository } from "../git/git-repository.js";
import { RunOrchestrator, type AdvanceError, type AdvanceResult, type StopReason } from "../orchestrator/run-orchestrator.js";
import { QuestionService } from "../questions/index.js";
import type { RunRecord } from "../persistence/runs.js";
import { WorkRepository, type WorkItemRecord } from "../persistence/work.js";
import { syncRunProjectStatus } from "../projects/index.js";
import { QaService } from "../qa/qa-service.js";
import { ReviewService } from "../review/review-service.js";
import { SkillRegistry } from "../skills/registry.js";
import { VendoredSkillRegistry } from "../skills/vendored-registry.js";
import type { RunState } from "../workflow/states.js";
import type { CliContext } from "./runtime.js";
import { loadConfig, projectRoot } from "./runtime.js";
import { createTerminalBatchPrompter, type BatchQuestionPrompter } from "./question-prompt.js";

export interface WorkOptions {
  /** GitHub issue to work on: imports the work item and starts or resumes its run. */
  issue?: number;
  /** Continue a specific run, for instance after a human gate. */
  runId?: string;
  title?: string;
  body?: string;
  accept?: string[];
  /** Human decision: the work item becomes Ready. */
  authorize?: boolean;
  /** Human decision: the environment now serves the worktree, so the preview is confirmed. */
  confirmPreview?: boolean;
  actor?: string;
  maxSteps?: number;
  /** Prompt for answers in the terminal when the run stops for questions. */
  interactive?: boolean;
}

export interface WorkDependencies {
  providerFactory?: ProviderFactory;
  github?: GitHubReader & GitHubWriter;
  environment?: EnvironmentProvider;
  /** When given, the documentation gate replaces the documentation roles. */
  documentationGate?: DocumentationVerifier;
  /** Test/injected prompter for `interactive` mode. */
  questionPrompter?: BatchQuestionPrompter;
}

export interface WorkResult {
  runId: string;
  workItemId: string;
  state: RunState;
  stop: StopReason;
  detail?: string;
  failure?: AdvanceError;
  steps: string[];
  next?: string;
  routes: Array<{ role: string; profile: string; provider: string; model: string }>;
  warnings: string[];
}

function registerProject(context: CliContext, config: ResolvedProjectConfig, configHash: string): void {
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

function skillBundleVersion(): string {
  const internal = SkillRegistry.load().versions();
  const vendored = VendoredSkillRegistry.load().list().map((skill) => `${skill.id}@${skill.pinned_commit}`);
  return `skills-${hashConfiguration({ internal, vendored }).slice(0, 12)}`;
}

function policyVersion(config: ResolvedProjectConfig): string {
  return `policy-${hashConfiguration({
    branches: config.branches,
    test_integration: config.test_integration,
    execution: config.execution,
  }).slice(0, 12)}`;
}

function criteriaFromIssueBody(body: string): string[] {
  return [...body.matchAll(/^\s*[-*]\s+\[[ xX]\]\s+(.+?)\s*$/gm)]
    .map((match) => match[1]!.trim())
    .filter((criterion) => criterion.length > 0);
}

async function resolveWorkItem(
  context: CliContext,
  work: WorkRepository,
  projectId: string,
  options: WorkOptions,
  github: GitHubReader,
): Promise<WorkItemRecord> {
  const issue = options.issue!;
  const existing = context.repository.getWorkItemByIssue(projectId, issue);
  let item = existing ? work.getWorkItem(String(existing.id)) : null;
  if (!item) {
    // GitHub is the source of truth for a published issue: title, body and the
    // acceptance checklist come from the issue itself unless explicit flags override them.
    const explicitComplete = Boolean(options.title) && Boolean(options.accept && options.accept.length > 0);
    let remote: Awaited<ReturnType<GitHubReader["getIssue"]>> | null = null;
    if (!explicitComplete) {
      try {
        remote = await github.getIssue(issue);
      } catch (error) {
        if (!(error instanceof FactoryError) || error.code !== "issue_not_found") throw error;
      }
    }
    const criteria = options.accept && options.accept.length > 0
      ? options.accept
      : remote
        ? criteriaFromIssueBody(remote.body)
        : [];
    if (criteria.length === 0) {
      throw new FactoryError({
        code: "work_item_criteria_missing",
        message: remote
          ? `Issue #${issue} has no acceptance checklist: add "- [ ] ..." items or pass --accept`
          : `Issue #${issue} is not imported yet: pass its acceptance criteria with --accept, or import it through intake`,
      });
    }
    item = work.createDraftWorkItem({
      id: `issue-${issue}`,
      projectId,
      title: options.title ?? remote?.title ?? `Issue #${issue}`,
      body: options.body ?? remote?.body ?? "",
      acceptanceCriteria: criteria,
    });
    item = work.attachIssue({ id: item.id, issueNumber: issue });
  } else if (options.accept && options.accept.length > 0 && item.acceptanceCriteria.length === 0) {
    item = work.updateDraft({
      id: item.id,
      title: options.title ?? item.title,
      body: options.body ?? item.body,
      acceptanceCriteria: options.accept,
    });
  }
  return options.authorize ? work.authorizeReady(item.id) : item;
}

export function nextAction(run: RunRecord, reviewDetail?: string, failure?: AdvanceError): string | undefined {
  if (failure) {
    if (failure.code === "attempt_already_active") {
      return `Run ${run.id} stopped because a previous attempt is still marked active (${failure.message}). Interrupted attempts are cleared under the Core lock when the next command starts; retry after recovery: factory work --run ${run.id}`;
    }
    return `Run ${run.id} stopped with ${failure.code}: ${failure.message}. Resolve the failure, then continue: factory work --run ${run.id}`;
  }
  switch (run.state) {
    case "review": {
      const reason = reviewDetail?.trim() ? ` (${reviewDetail.trim().slice(0, 600)})` : "";
      return `Review did not approve the current HEAD${reason}. Fix the review findings or human decision before retrying; re-running alone only re-reviews the same HEAD: factory work --run ${run.id}`;
    }
    case "preview":
      return `Point your environment at the worktree, then confirm it: factory work --run ${run.id} --confirm-preview`;
    case "local_approval":
      return `Review the preview, then approve it: factory approve-local --run ${run.id} --actor <you>`;
    case "test_integration":
      return `Merge the pull request toward the test branch, then continue: factory work --run ${run.id}`;
    case "awaiting_master_merge":
      return `Merge ${run.masterPrUrl ?? "the production pull request"} into ${run.baseBranch}, then continue: factory work --run ${run.id}`;
    case "waiting_input":
      return `Answer the questions locally (factory answer --run ${run.id}, or in the Factory UI), then the worker resumes it. Or continue now: factory work --run ${run.id} --interactive`;
    case "blocked":
    case "paused":
      return `Resolve the state and continue: factory work --run ${run.id}`;
    case "failed":
      return `The run failed; resolve the failure before retrying: factory work --run ${run.id}`;
    case "done":
      return undefined;
    default:
      return `Continue the run: factory work --run ${run.id}`;
  }
}

/**
 * Drives a real run on the deterministic lanes with the routed providers. It never
 * approves a local preview and never merges production: it stops at those gates and
 * only completes a run whose production pull request was merged by a human.
 */
export async function executeWork(
  context: CliContext,
  options: WorkOptions,
  dependencies: WorkDependencies = {},
): Promise<WorkResult> {
  if (!options.issue && !options.runId) {
    throw new FactoryError({ code: "work_argument_missing", message: "work needs --issue or --run" });
  }
  const { runtime, repository, workflow, database, paths } = context;
  const loaded = await loadConfig(runtime);
  const config = loaded.config;
  const projectId = config.project.id;
  registerProject(context, config, loaded.configHash);

  const git = new GitRepository({ repositoryPath: projectRoot(runtime) });
  const work = new WorkRepository(database);
  const build = new BuildService(repository, work, workflow, git);
  const github = dependencies.github ?? new GhGitHubProvider({
    repository: `${config.project.repository.owner}/${config.project.repository.name}`,
    owner: config.project.github_project.owner,
    projectNumber: config.project.github_project.number,
    testBranch: config.branches.test,
    ...(config.project.github_project.status_columns ? { statusColumns: config.project.github_project.status_columns } : {}),
  });

  let item: WorkItemRecord;
  let runId: string;
  if (options.runId) {
    const run = repository.getRun(options.runId);
    if (run.projectId !== projectId) {
      throw new FactoryError({
        code: "run_project_mismatch",
        message: `Run ${run.id} belongs to ${run.projectId}, not to ${projectId}`,
      });
    }
    item = work.getWorkItem(run.workItemId);
    runId = run.id;
  } else {
    item = await resolveWorkItem(context, work, projectId, options, github);
    const active = repository.getActiveRun(item.id);
    if (active) {
      runId = active.id;
    } else {
      const started = await build.startRun({
        projectId,
        workItemId: item.id,
        productionBranch: config.branches.production,
        testBranch: config.branches.test,
        verificationCommands: config.verification.commands.map((command) => command.command),
        configHash: loaded.configHash,
        skillBundleVersion: skillBundleVersion(),
        policyVersion: policyVersion(config),
        featurePrefix: config.branches.feature_prefix,
      });
      runId = started.run.id;
    }
  }

  const warnings: string[] = [];
  const syncBoardStatus = async (current: RunRecord): Promise<void> => {
    const synced = await syncRunProjectStatus({
      repository,
      github,
      run: current,
      issueNumber: item.githubIssueNumber,
    });
    if (synced.warning && !warnings.includes(synced.warning)) warnings.push(synced.warning);
  };

  // Mark the work as started before any long-running lane executes, so the board
  // leaves Ready immediately and a manual worker pass can never pick it twice.
  await syncBoardStatus(repository.getRun(runId));

  const router = new ProviderRouter(routingConfigFromProject(config), {
    env: runtime.env,
    credentials: config.credentials ?? {},
    ...(dependencies.providerFactory ? { factory: dependencies.providerFactory } : {}),
    ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
  });
  const useDocumentationRoles = dependencies.documentationGate === undefined;
  const analysisRoute = router.route("intake");
  const buildRoute = router.route("build");
  const qaRoute = router.route("qa");
  const securityRoute = router.route("security_review");
  const reviewRoute = router.route("review");
  const docsRoutes = useDocumentationRoles
    ? { user: router.route("docs_user"), technical: router.route("docs_technical"), review: router.route("docs_review") }
    : undefined;
  const routes = [buildRoute, qaRoute, securityRoute, reviewRoute, ...(docsRoutes ? [docsRoutes.user, docsRoutes.technical, docsRoutes.review] : [])]
    .map((route) => ({ role: route.role, profile: route.profile, provider: route.kind, model: route.model }));

  const environment = dependencies.environment ?? await createEnvironment(config.preview, {
    ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
  });
  const previews = new PreviewService(repository, workflow, environment);
  const gates = new HumanGateService(repository, workflow, previews);
  const documentationPaths = {
    user: config.documentation.user_path,
    technical: config.documentation.technical_path,
    assets: config.documentation.assets_path,
    featureMap: config.documentation.feature_map,
  };
  const fallbackDocumentationGate = new RepositoryDocumentationGate(git, documentationPaths);
  const documentationGate = dependencies.documentationGate ?? (useDocumentationRoles
    ? new DocumentationReviewGate(repository, fallbackDocumentationGate)
    : fallbackDocumentationGate);
  const release = new ReleaseService(repository, workflow, git, github, documentationGate, new VerificationRunner(resolve(paths.root, "artifacts")));
  const questions = new QuestionService(database, workflow);

  const orchestrator = new RunOrchestrator(
    repository,
    work,
    workflow,
    git,
    {
      build,
      qa: new QaService(repository, work, workflow, git),
      review: new ReviewService(repository, work, workflow, git),
      previews,
      gates,
      release,
      analysis: new AnalysisService(repository, work, workflow, git),
      questions,
    },
    {
      project: { id: config.project.id, name: config.project.name, repository: config.project.repository },
      providers: {
        build: buildRoute.provider,
        qa: qaRoute.provider,
        security: securityRoute.provider,
        review: reviewRoute.provider,
        ...(docsRoutes ? { docs: { user: docsRoutes.user.provider, technical: docsRoutes.technical.provider, review: docsRoutes.review.provider } } : {}),
      },
      models: { build: buildRoute.model, qa: qaRoute.model, security: securityRoute.model, review: reviewRoute.model },
      preview: { reuseRunning: config.preview.reuse_running, startIfNeeded: config.preview.start_if_needed },
      previewUrl: config.preview.url,
      testIntegration: { mode: config.test_integration.mode, autoMerge: config.test_integration.auto_merge },
      verificationCommands: config.verification.commands.map(({ id, command, timeout_seconds }) => ({ id, command, timeout_seconds })),
      documentation: documentationGate,
      ...(docsRoutes ? {
        documentationService: new DocumentationService(repository, work, workflow, git, documentationPaths, {
          privacy: config.documentation.screenshots.privacy,
        }),
      } : {}),
      maxAttemptsPerRole: config.execution.max_attempts_per_role,
      maxQuestionRounds: config.execution.max_question_rounds ?? 12,
      analysisProvider: {
        provider: analysisRoute.provider,
        ...(analysisRoute.model ? { model: analysisRoute.model } : {}),
      },
      ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}),
    },
  );

  if (options.confirmPreview) {
    const run = repository.getRun(runId);
    if (run.state === "local_approval") {
      await previews.confirmAtApproval({
        runId,
        headSha: run.headSha!,
        worktreePath: git.worktreePathFor(runId),
        reuseRunning: config.preview.reuse_running,
        startIfNeeded: config.preview.start_if_needed,
      });
    } else if (run.state === "preview") {
      const headSha = run.headSha!;
      await previews.prepare({
        runId,
        headSha,
        worktreePath: git.worktreePathFor(runId),
        reuseRunning: config.preview.reuse_running,
        startIfNeeded: config.preview.start_if_needed,
      });
      await previews.confirmReady(runId, headSha);
    } else {
      throw new FactoryError({
        code: "preview_confirmation_invalid",
        message: `The run is in ${run.state}, not in preview or awaiting local approval`,
      });
    }
  }

  const prompter = options.interactive ? (dependencies.questionPrompter ?? createTerminalBatchPrompter()) : undefined;
  const maxRounds = config.execution.max_question_rounds ?? 12;
  const maxIterations = prompter ? maxRounds + 2 : 3;
  const steps: string[] = [];
  let lastOutcome: AdvanceResult | undefined;
  let run = repository.getRun(runId);

  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    // Answers submitted from another process (UI / CLI) are consumed atomically here.
    questions.resumeSubmittedRun(runId);
    const outcome = await orchestrator.advance(runId);
    lastOutcome = outcome;
    steps.push(...outcome.steps);

    // The Core only observes the merge a human made on the production branch; it never merges.
    run = repository.getRun(runId);
    if (run.state === "awaiting_master_merge" && run.masterPrNumber) {
      const pullRequest = await github.getPullRequest(run.masterPrNumber);
      if (pullRequest.state === "MERGED" && pullRequest.mergeCommitOid) {
        await release.completeMaster({
          runId,
          productionBranch: config.branches.production,
          mergeCommitSha: pullRequest.mergeCommitOid,
          approvalId: `approval-master-${randomUUID()}`,
          actorId: options.actor ?? "cli-user",
        });
        run = repository.getRun(runId);
      }
    }
    if (run.state === "done") break;

    if (run.state === "waiting_input") {
      if (prompter) {
        const batch = questions.repository.findOpenForRun(runId);
        if (batch) {
          const answers = await prompter(batch);
          if (answers && answers.length > 0) {
            try {
              questions.submitAnswers({ requestId: batch.id, answers, actorId: options.actor ?? "cli-user" });
              continue;
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              if (!warnings.includes(message)) warnings.push(message);
            }
          }
          break;
        }
      }
      if (questions.repository.findSubmittedForRun(runId)) continue;
    }
    break;
  }

  run = repository.getRun(runId);
  await syncBoardStatus(run);

  if (run.state === "waiting_input" && config.questions?.github_mirror) {
    const openBatch = questions.repository.findOpenForRun(run.id);
    if (openBatch && item.githubIssueNumber !== null) {
      try {
        const issueNumber = item.githubIssueNumber;
        const questionLines = openBatch.questions.map((question, index) =>
          `${index + 1}. **${question.id}** — ${question.question}${question.recommendedAnswer ? `\n   _Recommended:_ ${question.recommendedAnswer}` : ""}`);
        await runRemoteOperation(repository, {
          key: `${openBatch.id}:github-question-mirror`,
          type: "question_mirror",
          runId: run.id,
          payload: { issueNumber, questionIds: openBatch.questions.map((question) => question.id) },
          execute: (operation) => github.addComment(issueNumber, [
            "[factory] Analysis needs your decisions. **Please answer locally, not on GitHub** — in the Factory UI (`factory ui serve`) or with:",
            `factory answer --run ${run.id}`,
            "",
            ...questionLines,
          ].join("\n"), operation),
          reference: (comment) => String(comment.id),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        warnings.push(`GitHub question mirror failed: ${message}`);
      }
    }
  }

  const next = nextAction(run, lastOutcome?.detail, lastOutcome?.error);
  return {
    runId,
    workItemId: item.id,
    state: run.state,
    stop: run.state === "done" ? "completed" : lastOutcome?.stop ?? "waiting",
    ...(lastOutcome?.detail ? { detail: lastOutcome.detail } : {}),
    ...(lastOutcome?.error ? { failure: lastOutcome.error } : {}),
    steps,
    ...(next ? { next } : {}),
    routes,
    warnings,
  };
}
