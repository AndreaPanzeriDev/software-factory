import type { GitHubReader, GitHubWriter } from "../adapters/github/types.js";
import { GhGitHubProvider } from "../adapters/github/gh-provider.js";
import { FactoryError } from "../errors/factory-error.js";
import { ProjectService } from "../projects/index.js";
import { QuestionService } from "../questions/index.js";
import { executeWork, type WorkDependencies, type WorkResult } from "./work-command.js";
import { loadConfig, type CliContext } from "./runtime.js";

export interface WorkerSkippedItem {
  issueNumber: number;
  code: string;
  message: string;
}

export interface WorkerPassResult {
  processed: Array<{
    workItemId: string;
    issueNumber: number;
    result: WorkResult;
  }>;
  skipped: WorkerSkippedItem[];
}

export interface WorkerDependencies extends WorkDependencies {
  githubClient?: GitHubReader & GitHubWriter;
}

function errorCode(error: unknown): string {
  return error instanceof FactoryError ? error.code : "sync_error";
}

function errorMessage(error: unknown): string {
  if (!(error instanceof FactoryError) || !error.details) {
    return error instanceof Error ? error.message : String(error);
  }
  const checks = (error.details as { checks?: Array<{ id?: string; status?: string; detail?: string }> }).checks;
  const failed = checks
    ?.filter((check) => check.status === "failed" && check.id)
    .map((check) => `${check.id}${check.detail ? `: ${check.detail}` : ""}`);
  if (!failed?.length) return error.message;
  return `${error.message} (${failed.join("; ")})`;
}

/**
 * Reconciles already-authorized work only:
 * - completes runs whose production pull request was merged by a human;
 * - resumes runs whose question batches were answered locally (UI/CLI --save-only).
 * It NEVER picks cards from the Ready column and never merges a pull request.
 * Starting a task is exclusively an explicit agent/CLI action (take_task / work --authorize).
 */
export async function executeSyncPass(context: CliContext, dependencies: WorkerDependencies = {}): Promise<WorkerPassResult> {
  const { config, configHash } = await loadConfig(context.runtime);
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
  const projectId = config.project.id;
  const github = dependencies.githubClient ?? dependencies.github ?? new GhGitHubProvider({
    repository: `${config.project.repository.owner}/${config.project.repository.name}`,
    owner: config.project.github_project.owner,
    projectNumber: config.project.github_project.number,
    testBranch: config.branches.test,
    ...(config.project.github_project.status_columns ? { statusColumns: config.project.github_project.status_columns } : {}),
  });
  const workDependencies: WorkDependencies = { ...dependencies, github };

  const processed: WorkerPassResult["processed"] = [];
  const skipped: WorkerPassResult["skipped"] = [];

  // Observe merged production pull requests even when the user merged while no panel was open.
  const waitingRows = context.database.prepare(`
    SELECT r.id, w.id AS work_item_id, w.github_issue_number
    FROM runs r
    JOIN work_items w ON w.id = r.work_item_id
    WHERE r.project_id = ?
      AND r.completed_at IS NULL
      AND r.state = 'awaiting_master_merge'
      AND r.master_pr_number IS NOT NULL
      AND w.github_issue_number IS NOT NULL
    ORDER BY r.updated_at, r.id
  `).all(projectId) as Array<{ id: string; work_item_id: string; github_issue_number: number }>;
  for (const row of waitingRows) {
    const run = context.repository.getRun(String(row.id));
    const pullRequest = await github.getPullRequest(run.masterPrNumber!);
    if (pullRequest.state !== "MERGED" || !pullRequest.mergeCommitOid) continue;
    const issueNumber = Number(row.github_issue_number);
    try {
      const result = await executeWork(context, { runId: run.id }, workDependencies);
      processed.push({ workItemId: String(row.work_item_id), issueNumber, result });
    } catch (error) {
      skipped.push({ issueNumber, code: errorCode(error), message: errorMessage(error) });
    }
  }

  // Runs parked on a human question whose answers were submitted locally without resuming.
  const questions = new QuestionService(context.database, context.workflow);
  for (const batch of questions.repository.listSubmittedRuns(projectId)) {
    if (!batch.runId) continue;
    const run = context.repository.getRun(batch.runId);
    const workItemRow = context.database.prepare("SELECT github_issue_number FROM work_items WHERE id = ?")
      .get(run.workItemId) as { github_issue_number?: number } | undefined;
    if (!workItemRow?.github_issue_number) continue;
    try {
      const result = await executeWork(context, { runId: run.id }, workDependencies);
      processed.push({ workItemId: run.workItemId, issueNumber: Number(workItemRow.github_issue_number), result });
    } catch (error) {
      skipped.push({ issueNumber: Number(workItemRow.github_issue_number), code: errorCode(error), message: errorMessage(error) });
    }
  }

  return { processed, skipped };
}

/** @deprecated Use executeSyncPass; the name remains only for older internal imports. */
export const executeWorkerPass = executeSyncPass;
