import type { GitHubReader, GitHubWriter } from "../adapters/github/types.js";
import { GhGitHubProvider } from "../adapters/github/gh-provider.js";
import { hashConfiguration } from "../config/hash.js";
import { FactoryError } from "../errors/factory-error.js";
import { ProjectService, PROJECT_STATUS, resolveProjectItemStatus, syncRunProjectStatus } from "../projects/index.js";
import { QuestionService } from "../questions/index.js";
import { runRemoteOperation } from "../remote/operations.js";
import { executeWork, type WorkDependencies, type WorkResult } from "./work-command.js";
import { loadConfig, type CliContext } from "./runtime.js";

export interface WorkerSkippedItem {
  issueNumber: number;
  code: string;
  message: string;
  comment?: string;
}

export interface WorkerPassResult {
  processed: Array<{
    workItemId: string;
    issueNumber: number;
    result: WorkResult;
    comment?: string;
  }>;
  skipped: WorkerSkippedItem[];
}

export interface WorkerDependencies extends WorkDependencies {
  githubClient?: GitHubReader & GitHubWriter;
}

function errorCode(error: unknown): string {
  return error instanceof FactoryError ? error.code : "worker_error";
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

async function commentWorkerFailure(
  context: CliContext,
  github: GitHubReader & GitHubWriter,
  issueNumber: number,
  stage: "ready" | "merge",
  code: string,
  message: string,
): Promise<string> {
  const body = stage === "ready"
    ? [
        "[factory] This item is in Ready but the factory could not start it.",
        `Failure: \`${code}\` — ${message}`,
        "Fix the issue, then leave it in Ready or move it back to Ready to retry.",
      ].join("\n")
    : [
        "[factory] The production pull request was merged but the factory could not close the run.",
        `Failure: \`${code}\` — ${message}`,
        "Check the production branch and continue the run after resolving the failure.",
      ].join("\n");
  return runRemoteOperation(context.repository, {
    key: `worker:${issueNumber}:${stage}-blocked:${code}:${hashConfiguration({ message }).slice(0, 12)}`,
    type: stage === "ready" ? "ready_item_blocked" : "merge_completion_blocked",
    payload: { issueNumber, code, message },
    execute: (operation) => github.addComment(issueNumber, body, operation),
    reference: (comment) => String(comment.id),
  });
}

/**
 * One scheduler pass driven by the GitHub Project board:
 * - completes runs whose production pull request was merged by a human;
 * - starts work items currently in the Ready column, up to max_concurrent_runs;
 * - mirrors every outcome as an idempotent comment on the GitHub issue.
 * It never approves local work and never merges a pull request.
 */
export async function executeWorkerPass(context: CliContext, dependencies: WorkerDependencies = {}): Promise<WorkerPassResult> {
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
  const maxRuns = Math.max(1, config.execution.max_concurrent_runs);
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

  const questions = new QuestionService(context.database, context.workflow);

  const recordResult = async (workItemId: string, issueNumber: number, result: WorkResult): Promise<void> => {
    const run = context.repository.getRun(result.runId);
    const openRound = result.state === "waiting_input"
      ? questions.repository.findOpenForRun(run.id)?.round ?? "open"
      : "resolved";
    const commentLines = [
      `[factory] run \`${result.runId}\` is now in \`${result.state}\`.`,
      ...(result.failure ? [`Failure: \`${result.failure.code}\` — ${result.failure.message}`] : []),
      ...(result.detail && !result.failure ? [`Detail: ${result.detail}`] : []),
      ...(result.next ? [`Next: ${result.next}`] : []),
      ...result.warnings.map((warning) => `Warning: ${warning}`),
    ];
    const commentId = await runRemoteOperation(context.repository, {
      key: `worker:${result.runId}:status:${result.state}:${run.headSha ?? "no-head"}:${result.failure?.code ?? "ok"}:${openRound}`,
      type: "status_comment",
      runId: result.runId,
      payload: { state: result.state, headSha: run.headSha, failure: result.failure?.code ?? null, round: openRound },
      ...(run.headSha ? { expectedHeadSha: run.headSha } : {}),
      execute: (operation) => github.addComment(issueNumber, commentLines.join("\n"), operation),
      reference: (comment) => String(comment.id),
    });
    processed.push({ workItemId, issueNumber, result, comment: commentId });
  };

  // Observe merged production pull requests even when the human merged while the
  // worker was idle. completeMaster verifies the merge on the remote branch.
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
      await recordResult(String(row.work_item_id), issueNumber, result);
    } catch (error) {
      const code = errorCode(error);
      const message = errorMessage(error);
      let comment: string | undefined;
      try {
        comment = await commentWorkerFailure(context, github, issueNumber, "merge", code, message);
      } catch {
        // The merge-completion failure is still reported in the pass result.
      }
      skipped.push({ issueNumber, code, message, ...(comment ? { comment } : {}) });
    }
  }

  // Runs parked on a human question whose answers were submitted locally (UI or CLI).
  for (const batch of questions.repository.listSubmittedRuns(projectId)) {
    if (!batch.runId) continue;
    const run = context.repository.getRun(batch.runId);
    const workItemRow = context.database.prepare("SELECT github_issue_number FROM work_items WHERE id = ?").get(run.workItemId) as { github_issue_number?: number } | undefined;
    if (!workItemRow?.github_issue_number) continue;
    try {
      const result = await executeWork(context, { runId: run.id }, workDependencies);
      await recordResult(run.workItemId, Number(workItemRow.github_issue_number), result);
    } catch (error) {
      skipped.push({ issueNumber: Number(workItemRow.github_issue_number), code: errorCode(error), message: errorMessage(error) });
    }
  }

  const boardItems = await github.getProjectItems(config.project.github_project.number);
  const statusColumns = config.project.github_project.status_columns;
  const readyItems = boardItems.filter((item) => resolveProjectItemStatus(item, statusColumns) === PROJECT_STATUS.ready);
  let started = 0;
  for (const boardItem of readyItems) {
    if (started >= maxRuns) break;
    const issueNumber = boardItem.issueNumber;

    const workItemRow = context.database.prepare(
      "SELECT id FROM work_items WHERE project_id = ? AND github_issue_number = ?",
    ).get(projectId, issueNumber) as { id?: string } | undefined;
    if (workItemRow?.id) {
      const active = context.repository.getActiveRun(workItemRow.id);
      if (active) {
        // Repair a card left in Ready by an interrupted previous pass.
        await syncRunProjectStatus({ repository: context.repository, github, run: active, issueNumber });
        continue;
      }
    }

    try {
      const issue = await github.getIssue(issueNumber);
      if (issue.state === "CLOSED") continue;
    } catch (error) {
      const code = errorCode(error);
      const message = errorMessage(error);
      skipped.push({ issueNumber, code, message });
      continue;
    }

    try {
      // Moving a card to Ready is the explicit human authorization. resolveWorkItem
      // imports the issue body/checklist when the local work item does not exist yet.
      const result = await executeWork(context, { issue: issueNumber, authorize: true }, workDependencies);
      await recordResult(result.workItemId, issueNumber, result);
      started += 1;
    } catch (error) {
      const code = errorCode(error);
      const message = errorMessage(error);
      let comment: string | undefined;
      try {
        comment = await commentWorkerFailure(context, github, issueNumber, "ready", code, message);
      } catch {
        // Keep processing other Ready cards even if the explanatory comment fails.
      }
      skipped.push({ issueNumber, code, message, ...(comment ? { comment } : {}) });
    }
  }

  return { processed, skipped };
}
