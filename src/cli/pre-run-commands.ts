import { ProviderRouter, routingConfigFromProject, type ProviderFactory } from "../agents/router.js";
import { ProjectAgentRunner } from "../agents/runner.js";
import { GhGitHubProvider, type GitHubReader, type GitHubWriter } from "../adapters/github/index.js";
import type { ResolvedProjectConfig } from "../config/load.js";
import { FactoryError } from "../errors/factory-error.js";
import { GitRepository } from "../git/git-repository.js";
import { IntakeService } from "../intake/index.js";
import { WorkRepository, type WorkItemRecord } from "../persistence/work.js";
import { PlanService } from "../planning/index.js";
import { ProjectService, PROJECT_STATUS, PROJECT_STATUS_ORDER, applyProjectStatus, parseProjectStatus, readyStatusKey } from "../projects/index.js";
import { ResearchService } from "../research/index.js";
import type { CliContext, CliRuntime } from "./runtime.js";
import { loadConfig, projectRoot } from "./runtime.js";

export interface PreRunDependencies {
  providerFactory?: ProviderFactory;
  github?: GitHubReader & GitHubWriter;
}

interface Prepared {
  config: ResolvedProjectConfig;
  configHash: string;
  baseSha: string;
  workspacePath: string;
  router: ProviderRouter;
  github: GitHubReader & GitHubWriter;
}

async function prepare(context: CliContext, runtime: CliRuntime, dependencies: PreRunDependencies): Promise<Prepared> {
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
  const workspacePath = projectRoot(runtime);
  const baseSha = await new GitRepository({ repositoryPath: workspacePath }).currentHead(workspacePath);
  const router = new ProviderRouter(routingConfigFromProject(config), {
    env: runtime.env,
    credentials: config.credentials ?? {},
    ...(dependencies.providerFactory ? { factory: dependencies.providerFactory } : {}),
    ...(runtime.fetch ? { fetch: runtime.fetch } : {}),
  });
  const github = dependencies.github ?? new GhGitHubProvider({
    repository: `${config.project.repository.owner}/${config.project.repository.name}`,
    owner: config.project.github_project.owner,
    projectNumber: config.project.github_project.number,
    testBranch: config.branches.test,
    ...(config.project.github_project.status_columns ? { statusColumns: config.project.github_project.status_columns } : {}),
  });
  return { config, configHash: loaded.configHash, baseSha, workspacePath, router, github };
}

export async function executeIntakeDraft(
  context: CliContext,
  input: { request?: string; title?: string; workItemId?: string; workItemTitle?: string },
  dependencies: PreRunDependencies = {},
) {
  const prepared = await prepare(context, context.runtime, dependencies);
  const route = prepared.router.route("intake");
  const work = new WorkRepository(context.database);
  const runner = new ProjectAgentRunner(context.database, prepared.config.project.id);
  const request = input.request ?? (input.workItemId ? work.getWorkItem(input.workItemId).body : "");
  if (!request.trim()) {
    throw new FactoryError({ code: "intake_request_missing", message: "intake draft needs --request, or --work-item with existing content" });
  }
  const result = await new IntakeService(work, runner).draft({
    projectId: prepared.config.project.id,
    baseSha: prepared.baseSha,
    workspacePath: prepared.workspacePath,
    request,
    provider: route.provider,
    model: route.model,
    ...(input.title ? { title: input.title } : {}),
    ...(input.workItemId ? { workItemId: input.workItemId } : {}),
  });
  return {
    workItem: result.workItem,
    outcome: result.result.outcome,
    open_questions: result.result.open_questions,
  };
}

export async function executeIntakeApprove(
  context: CliContext,
  input: { workItemId: string; labels?: string[]; backlogStatus?: string },
  dependencies: PreRunDependencies = {},
): Promise<WorkItemRecord> {
  const prepared = await prepare(context, context.runtime, dependencies);
  const work = new WorkRepository(context.database);
  const runner = new ProjectAgentRunner(context.database, prepared.config.project.id);
  const backlogStatus = parseRequestedStatus(input.backlogStatus);
  return new IntakeService(work, runner).approveDraft({
    workItemId: input.workItemId,
    github: prepared.github,
    ...(input.labels ? { labels: input.labels } : {}),
    ...(backlogStatus ? { backlogStatus } : {}),
  });
}

function parseRequestedStatus(value: string | undefined) {
  if (value === undefined) return undefined;
  const parsed = parseProjectStatus(value);
  if (!parsed) {
    throw new FactoryError({
      code: "invalid_project_status",
      message: `Unknown project stage: ${value}`,
      details: { allowed: PROJECT_STATUS_ORDER },
    });
  }
  return parsed;
}

export async function executePlanDraft(
  context: CliContext,
  input: { request: string; sourceWorkItemId?: string },
  dependencies: PreRunDependencies = {},
) {
  const prepared = await prepare(context, context.runtime, dependencies);
  const route = prepared.router.route("plan");
  const work = new WorkRepository(context.database);
  const runner = new ProjectAgentRunner(context.database, prepared.config.project.id);
  return new PlanService(work, runner).draft({
    projectId: prepared.config.project.id,
    baseSha: prepared.baseSha,
    workspacePath: prepared.workspacePath,
    request: input.request,
    provider: route.provider,
    model: route.model,
    ...(input.sourceWorkItemId ? { sourceWorkItemId: input.sourceWorkItemId } : {}),
  });
}

export function executePlanApprove(context: CliContext, planId: string) {
  const work = new WorkRepository(context.database);
  const plan = work.getPlan(planId);
  const service = new PlanService(work, new ProjectAgentRunner(context.database, plan.projectId));
  return service.approve(planId);
}

export async function executePlanPublish(
  context: CliContext,
  input: { planId: string; labels?: string[]; backlogStatus?: string },
  dependencies: PreRunDependencies = {},
) {
  const prepared = await prepare(context, context.runtime, dependencies);
  const work = new WorkRepository(context.database);
  const service = new PlanService(work, new ProjectAgentRunner(context.database, prepared.config.project.id));
  const backlogStatus = parseRequestedStatus(input.backlogStatus);
  return service.publish({
    planId: input.planId,
    github: prepared.github,
    ...(input.labels ? { labels: input.labels } : {}),
    ...(backlogStatus ? { backlogStatus } : {}),
  });
}

export async function executeResearch(
  context: CliContext,
  input: { question: string; workItemId?: string },
  dependencies: PreRunDependencies = {},
) {
  const prepared = await prepare(context, context.runtime, dependencies);
  const route = prepared.router.route("docs_research");
  const work = new WorkRepository(context.database);
  const runner = new ProjectAgentRunner(context.database, prepared.config.project.id);
  return new ResearchService(work, runner).research({
    projectId: prepared.config.project.id,
    baseSha: prepared.baseSha,
    workspacePath: prepared.workspacePath,
    question: input.question,
    provider: route.provider,
    model: route.model,
    ...(input.workItemId ? { workItemId: input.workItemId } : {}),
  });
}

/** Explicit human authorization that makes a work item Ready. Never automatic. */
export async function executeReady(
  context: CliContext,
  input: { workItemId?: string; issue?: number },
  dependencies: PreRunDependencies = {},
): Promise<WorkItemRecord> {
  const work = new WorkRepository(context.database);
  let id = input.workItemId;
  if (!id) {
    if (input.issue === undefined) {
      throw new FactoryError({ code: "ready_argument_missing", message: "ready needs --work-item or --issue" });
    }
    const projectId = (context.database.prepare("SELECT project_id FROM work_items WHERE github_issue_number = ? ORDER BY updated_at DESC LIMIT 1").get(input.issue) as { project_id?: string } | undefined)?.project_id;
    if (!projectId) throw new FactoryError({ code: "work_item_not_found", message: `No work item for issue #${input.issue}` });
    const row = context.database.prepare("SELECT id FROM work_items WHERE project_id = ? AND github_issue_number = ?").get(projectId, input.issue) as { id?: string } | undefined;
    if (!row?.id) throw new FactoryError({ code: "work_item_not_found", message: `No work item for issue #${input.issue}` });
    id = row.id;
  }
  const existing = work.getWorkItem(id);
  const prepared = existing.githubIssueNumber === null
    ? undefined
    : await prepare(context, context.runtime, dependencies);
  const item = work.authorizeReady(id);
  if (prepared && item.githubIssueNumber !== null && item.readyAuthorizedAt) {
    await applyProjectStatus({
      repository: context.repository,
      github: prepared.github,
      issueNumber: item.githubIssueNumber,
      status: PROJECT_STATUS.ready,
      key: readyStatusKey(item.id, item.readyAuthorizedAt),
    });
  }
  return item;
}
