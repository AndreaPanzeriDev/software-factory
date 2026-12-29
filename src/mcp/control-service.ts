import { randomUUID } from "node:crypto";
import type { GitHubReader, GitHubWriter } from "../adapters/github/types.js";
import { GhGitHubProvider } from "../adapters/github/gh-provider.js";
import type { WorkDependencies, WorkResult } from "../cli/work-command.js";
import { executeWork } from "../cli/work-command.js";
import { approveLocal } from "../cli/run-command.js";
import { executeIntakeApprove, executeIntakeDraft } from "../cli/pre-run-commands.js";
import { loadConfig, openCliContext, type CliContext, type CliRuntime } from "../cli/runtime.js";
import type { ResolvedProjectConfig } from "../config/load.js";
import { FactoryError } from "../errors/factory-error.js";
import type { InputRequestRecord, QuestionAnswer } from "../persistence/input-requests.js";
import type { RunRecord } from "../persistence/runs.js";
import { WorkRepository, type WorkItemRecord } from "../persistence/work.js";
import { ProjectService, PROJECT_STATUS, resolveProjectItemStatus, type ProjectStatus } from "../projects/index.js";
import { QuestionService } from "../questions/index.js";

export interface ControlDependencies {
  providerFactory?: WorkDependencies["providerFactory"];
  github?: GitHubReader & GitHubWriter;
  environment?: WorkDependencies["environment"];
  documentationGate?: WorkDependencies["documentationGate"];
  questionPrompter?: WorkDependencies["questionPrompter"];
}

export type ControlJobKind = "take_task" | "resume_run" | "answer_questions" | "confirm_preview" | "approve_local" | "create_task" | "publish_task" | "merge_completion";

export interface ControlJobView {
  id: string;
  kind: ControlJobKind;
  status: "queued" | "running" | "done" | "error";
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  runId?: string;
  result?: unknown;
  error?: Record<string, unknown>;
}

interface InternalJob extends ControlJobView {
  status: ControlJobView["status"];
  issueNumber?: number;
}

interface PreparedContext {
  config: ResolvedProjectConfig;
  configHash: string;
  github: GitHubReader & GitHubWriter;
}

function serializeError(error: unknown): Record<string, unknown> {
  if (error instanceof FactoryError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  return {
    code: "control_error",
    message: error instanceof Error ? error.message : String(error),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractRunId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.runId === "string") return value.runId;
  return extractRunId(value.result);
}

function questionView(batch: InputRequestRecord): Record<string, unknown> {
  return {
    id: batch.id,
    runId: batch.runId,
    workItemId: batch.workItemId,
    role: batch.role,
    stage: batch.stage,
    round: batch.round,
    status: batch.status,
    questions: batch.questions,
    answers: batch.answers,
    context: batch.context,
    createdAt: batch.createdAt,
    answeredAt: batch.answeredAt,
  };
}

function workItemView(item: WorkItemRecord): Record<string, unknown> {
  return {
    id: item.id,
    issueNumber: item.githubIssueNumber,
    title: item.title,
    body: item.body,
    acceptanceCriteria: item.acceptanceCriteria,
    kind: item.kind,
    readyAuthorizedAt: item.readyAuthorizedAt,
  };
}

function runView(run: RunRecord): Record<string, unknown> {
  return {
    id: run.id,
    workItemId: run.workItemId,
    state: run.state,
    resumeState: run.resumeState,
    branches: { production: run.baseBranch, test: run.testBranch },
    baseSha: run.baseSha,
    headSha: run.headSha,
    masterPrNumber: run.masterPrNumber,
    masterPrUrl: run.masterPrUrl,
    mergeCommitSha: run.mergeCommitSha,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    completedAt: run.completedAt,
  };
}

function nextActionFor(run: RunRecord, openBatch: InputRequestRecord | null, submittedBatch: InputRequestRecord | null): Record<string, unknown> | null {
  switch (run.state) {
    case "waiting_input":
      if (openBatch && openBatch.status === "open") {
        return {
          kind: "answer_questions",
          tool: "factory_answer_questions",
          runId: run.id,
          requestId: openBatch.id,
          questions: openBatch.questions,
          context: openBatch.context,
          role: openBatch.role,
        };
      }
      if (submittedBatch) {
        return {
          kind: "resume_run",
          tool: "factory_resume_run",
          runId: run.id,
          detail: "Answers are saved; resume the run to continue.",
        };
      }
      return {
        kind: "resume_run",
        tool: "factory_resume_run",
        runId: run.id,
        detail: "The run is waiting for input without an open question batch.",
      };
    case "preview":
      return {
        kind: "confirm_preview",
        tool: "factory_confirm_preview",
        runId: run.id,
        detail: "Make the worktree available at the preview URL, then confirm the preview after the user explicitly confirms it.",
      };
    case "local_approval":
      return {
        kind: "approve_local",
        tool: "factory_approve_local",
        runId: run.id,
        detail: "The preview and documentation are ready for the user's local approval.",
      };
    case "awaiting_master_merge":
      return {
        kind: "merge_on_github",
        runId: run.id,
        prUrl: run.masterPrUrl,
        branch: run.baseBranch,
        detail: "The user must merge the production pull request on GitHub; the Core never merges it.",
      };
    case "test_integration":
      return {
        kind: "resume_run",
        tool: "factory_resume_run",
        runId: run.id,
        detail: "The test integration pull request awaits a merge (or a direct merge), then resume the run.",
      };
    case "done":
      return null;
    case "failed":
      return {
        kind: "resume_run",
        tool: "factory_resume_run",
        runId: run.id,
        detail: "The run stopped with a failure; inspect the failure and retry after resolving it.",
      };
    default:
      return {
        kind: "resume_run",
        tool: "factory_resume_run",
        runId: run.id,
      };
  }
}

function parseAnswerInput(input: unknown, batch: InputRequestRecord): QuestionAnswer[] {
  if (Array.isArray(input)) {
    return input.map((entry, index) => {
      if (!isRecord(entry) || typeof entry.questionId !== "string" || typeof entry.answer !== "string") {
        throw new FactoryError({
          code: "question_answer_invalid",
          message: `answers[${index}] must be { "questionId": string, "answer": string }`,
        });
      }
      return { questionId: entry.questionId, answer: entry.answer };
    });
  }
  if (isRecord(input)) {
    return Object.entries(input).map(([questionId, answer]) => {
      if (typeof answer !== "string") {
        throw new FactoryError({ code: "question_answer_invalid", message: `Answer for ${questionId} must be a string` });
      }
      return { questionId, answer };
    });
  }
  if (input === undefined && batch.questions.length > 0) return [];
  throw new FactoryError({ code: "question_answer_invalid", message: "answers must be an array of objects or an object keyed by questionId" });
}

function isAgentClientList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/**
 * Agent-facing control plane. It reuses the deterministic CLI services and keeps a
 * small in-process job queue for long-running work. Jobs are intentionally not
 * daemonized: if the agent panel closes, the process exits and the next session
 * recovers from SQLite.
 */
export class FactoryControlService {
  private readonly jobs = new Map<string, InternalJob>();
  private readonly waiters = new Set<() => void>();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly runtime: CliRuntime,
    private readonly dependencies: ControlDependencies = {},
  ) {}

  private get workDependencies(): WorkDependencies {
    return {
      ...(this.dependencies.providerFactory ? { providerFactory: this.dependencies.providerFactory } : {}),
      ...(this.dependencies.github ? { github: this.dependencies.github } : {}),
      ...(this.dependencies.environment ? { environment: this.dependencies.environment } : {}),
      ...(this.dependencies.documentationGate ? { documentationGate: this.dependencies.documentationGate } : {}),
      ...(this.dependencies.questionPrompter ? { questionPrompter: this.dependencies.questionPrompter } : {}),
    };
  }

  private async withUnlocked<T>(action: (context: CliContext) => Promise<T> | T): Promise<T> {
    const context = await openCliContext(this.runtime, { lock: false });
    try {
      return await action(context);
    } finally {
      try {
        context.database.close();
      } finally {
        await context.release();
      }
    }
  }

  private registerProject(context: CliContext, config: ResolvedProjectConfig, configHash: string): void {
    if (context.repository.getProject(config.project.id)) return;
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
  }

  private githubFor(config: ResolvedProjectConfig): GitHubReader & GitHubWriter {
    return this.dependencies.github ?? new GhGitHubProvider({
      repository: `${config.project.repository.owner}/${config.project.repository.name}`,
      owner: config.project.github_project.owner,
      projectNumber: config.project.github_project.number,
      testBranch: config.branches.test,
      ...(config.project.github_project.status_columns ? { statusColumns: config.project.github_project.status_columns } : {}),
    });
  }

  private async prepare(): Promise<PreparedContext> {
    const loaded = await loadConfig(this.runtime);
    return {
      config: loaded.config,
      configHash: loaded.configHash,
      github: this.githubFor(loaded.config),
    };
  }

  private notify(): void {
    for (const wake of [...this.waiters]) wake();
    this.waiters.clear();
  }

  private waitForNotification(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(finish);
        resolve();
      };
      this.waiters.add(finish);
      const timer = setTimeout(finish, Math.max(1, timeoutMs));
    });
  }

  private async waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await this.waitForNotification(Math.min(remaining, 150));
    }
    return true;
  }

  private hasActiveJob(): boolean {
    for (const job of this.jobs.values()) {
      if (job.status === "queued" || job.status === "running") return true;
    }
    return false;
  }

  private jobView(job: InternalJob): ControlJobView {
    return {
      id: job.id,
      kind: job.kind,
      status: job.status,
      createdAt: job.createdAt,
      ...(job.startedAt ? { startedAt: job.startedAt } : {}),
      ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
      ...(job.runId ? { runId: job.runId } : {}),
      ...(job.result !== undefined ? { result: job.result } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  private enqueue(
    kind: ControlJobKind,
    action: (context: CliContext) => Promise<unknown>,
    options: { issueNumber?: number; runId?: string } = {},
  ): ControlJobView {
    const job: InternalJob = {
      id: `job-${randomUUID()}`,
      kind,
      status: "queued",
      createdAt: new Date().toISOString(),
      ...(options.runId ? { runId: options.runId } : {}),
      ...(options.issueNumber !== undefined ? { issueNumber: options.issueNumber } : {}),
    };
    this.jobs.set(job.id, job);
    this.queue = this.queue.then(async () => {
      job.status = "running";
      job.startedAt = new Date().toISOString();
      this.notify();
      let context: CliContext | undefined;
      try {
        context = await openCliContext(this.runtime);
        const result = await action(context);
        job.result = result;
        const runId = extractRunId(result);
        if (runId) job.runId = runId;
        job.status = "done";
      } catch (error) {
        job.error = serializeError(error);
        job.status = "error";
      } finally {
        if (context) {
          try {
            context.database.close();
          } finally {
            await context.release().catch(() => undefined);
          }
        }
        job.finishedAt = new Date().toISOString();
        this.notify();
      }
    });
    this.notify();
    return this.jobView(job);
  }

  private async latestJobForRun(runId: string): Promise<ControlJobView | undefined> {
    const matches = [...this.jobs.values()].filter((job) => job.runId === runId);
    const latest = matches.at(-1);
    return latest ? this.jobView(latest) : undefined;
  }

  private async resolveRunForIssue(issueNumber: number): Promise<{ run: RunRecord | null; workItemId: string | null }> {
    return this.withUnlocked((context) => {
      const loadedPromise = loadConfig(this.runtime);
      return loadedPromise.then((loaded) => {
        const projectId = loaded.config.project.id;
        const row = context.database.prepare(
          "SELECT id FROM work_items WHERE project_id = ? AND github_issue_number = ?",
        ).get(projectId, issueNumber) as { id?: string } | undefined;
        if (!row?.id) return { run: null, workItemId: null };
        const active = context.repository.getActiveRun(row.id);
        if (active) return { run: active, workItemId: row.id };
        const latestRow = context.database.prepare(
          "SELECT id FROM runs WHERE work_item_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1",
        ).get(row.id) as { id?: string } | undefined;
        return {
          run: latestRow?.id ? context.repository.getRun(latestRow.id) : null,
          workItemId: row.id,
        };
      });
    });
  }

  async listTasks(): Promise<Record<string, unknown>> {
    const { config, configHash, github } = await this.prepare();
    const boardItems = await github.getProjectItems(config.project.github_project.number);
    const statusColumns = config.project.github_project.status_columns;
    const projectId = config.project.id;
    const local = await this.withUnlocked((context) => {
      this.registerProject(context, config, configHash);
      const work = new WorkRepository(context.database);
      const items = context.database.prepare(
        "SELECT * FROM work_items WHERE project_id = ? AND github_issue_number IS NOT NULL",
      ).all(projectId) as Array<Record<string, unknown>>;
      const byIssue = new Map<number, WorkItemRecord>();
      for (const row of items) {
        const id = String(row.id);
        try {
          const item = work.getWorkItem(id);
          if (item.githubIssueNumber !== null) byIssue.set(item.githubIssueNumber, item);
        } catch {
          // A dangling local row is ignored; the board remains the source of tasks.
        }
      }
      const runs = new Map<string, RunRecord | null>();
      for (const [issueNumber, item] of byIssue) {
        const active = context.repository.getActiveRun(item.id);
        if (active) {
          runs.set(String(issueNumber), active);
          continue;
        }
        const latest = context.database.prepare(
          "SELECT id FROM runs WHERE work_item_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1",
        ).get(item.id) as { id?: string } | undefined;
        runs.set(String(issueNumber), latest?.id ? context.repository.getRun(latest.id) : null);
      }
      const openBatches = context.database.prepare(
        "SELECT run_id, COUNT(*) AS count FROM input_requests WHERE project_id = ? AND status = 'open' GROUP BY run_id",
      ).all(projectId) as Array<{ run_id: string | null; count: number }>;
      const openByRun = new Map(openBatches.map((row) => [row.run_id ?? "", Number(row.count)]));
      return { byIssue, runs, openByRun };
    });

    const tasks = boardItems.map((item) => {
      const workItem = local.byIssue.get(item.issueNumber);
      const run = local.runs.get(String(item.issueNumber)) ?? null;
      const stage = resolveProjectItemStatus(item, statusColumns);
      return {
        issueNumber: item.issueNumber,
        title: item.title ?? workItem?.title ?? `Issue #${item.issueNumber}`,
        column: item.status,
        stage,
        canTake: stage === PROJECT_STATUS.ready,
        workItemId: workItem?.id ?? null,
        run: run ? { id: run.id, state: run.state, updatedAt: run.updatedAt } : null,
        openQuestions: run ? local.openByRun.get(run.id) ?? 0 : 0,
      };
    });
    return {
      project: { id: projectId, repository: `${config.project.repository.owner}/${config.project.repository.name}` },
      tasks,
    };
  }

  async listQuestions(): Promise<Record<string, unknown>> {
    const loaded = await loadConfig(this.runtime).catch(() => undefined);
    const projectId = loaded?.config.project.id ?? null;
    return this.withUnlocked((context) => {
      const service = new QuestionService(context.database, context.workflow);
      const open = service.repository.listOpenInbox(projectId);
      const submitted = projectId
        ? service.repository.listSubmittedRuns(projectId).map((batch) => questionView(batch))
        : [];
      return {
        questions: open.map((view) => service.toInboxItem(view)),
        submitted,
      };
    });
  }

  private async maybeCompleteMergedRun(run: RunRecord, config: PreparedContext): Promise<{ job?: ControlJobView; warning?: string }> {
    if (run.state !== "awaiting_master_merge" || !run.masterPrNumber) return {};
    const existing = [...this.jobs.values()].find(
      (job) => job.kind === "merge_completion" && job.runId === run.id,
    );
    if (existing) return { job: this.jobView(existing) };
    try {
      const pullRequest = await config.github.getPullRequest(run.masterPrNumber);
      if (pullRequest.state !== "MERGED" || !pullRequest.mergeCommitOid) return {};
      const job = this.enqueue("merge_completion", (context) => executeWork(context, { runId: run.id }, this.workDependencies), { runId: run.id });
      return { job };
    } catch (error) {
      return { warning: `Unable to inspect production pull request: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private async statusForRun(runId: string, options: { observeMerge?: boolean } = {}): Promise<Record<string, unknown>> {
    const loaded = await loadConfig(this.runtime);
    const data = await this.withUnlocked((context) => {
      const run = context.repository.getRun(runId);
      const work = new WorkRepository(context.database);
      const item = work.getWorkItem(run.workItemId);
      const questions = new QuestionService(context.database, context.workflow);
      const batches = questions.repository.listForRun(runId);
      const openBatch = batches.filter((batch) => batch.status === "open").at(-1) ?? null;
      const submittedBatch = batches.filter((batch) => batch.status === "submitted").at(-1) ?? null;
      const latestJob = [...this.jobs.values()].filter((job) => job.runId === runId).at(-1);
      return {
        run,
        item,
        openBatch,
        submittedBatch,
        latestJob,
      };
    });
    const warnings: string[] = [];
    let syncJob: ControlJobView | undefined;
    if (options.observeMerge !== false && data.run.state === "awaiting_master_merge") {
      const merged = await this.maybeCompleteMergedRun(data.run, {
        config: loaded.config,
        configHash: loaded.configHash,
        github: this.githubFor(loaded.config),
      });
      if (merged.job) syncJob = merged.job;
      if (merged.warning) warnings.push(merged.warning);
    }
    const job = data.latestJob ? this.jobView(data.latestJob) : undefined;
    const next = syncJob && (syncJob.status === "queued" || syncJob.status === "running")
      ? { kind: "wait", tool: "factory_wait", jobId: syncJob.id, runId, detail: "Observing the merged production pull request; wait for completion." }
      : nextActionFor(data.run, data.openBatch, data.submittedBatch);
    return {
      run: runView(data.run),
      workItem: workItemView(data.item),
      questions: {
        open: data.openBatch ? questionView(data.openBatch) : null,
        submitted: data.submittedBatch ? questionView(data.submittedBatch) : null,
      },
      nextAction: next,
      ...(job ? { job } : {}),
      ...(syncJob ? { syncJob } : {}),
      warnings,
    };
  }

  private async statusForJob(jobId: string): Promise<Record<string, unknown>> {
    const job = this.jobs.get(jobId);
    if (!job) throw new FactoryError({ code: "job_not_found", message: `Unknown job: ${jobId}` });
    const view = this.jobView(job);
    if (job.runId) {
      return { job: view, ...(await this.statusForRun(job.runId)) };
    }
    return { job: view };
  }

  async getStatus(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof input.jobId === "string" && input.jobId.trim()) {
      return this.statusForJob(input.jobId);
    }
    if (typeof input.runId === "string" && input.runId.trim()) {
      const status = await this.statusForRun(input.runId.trim());
      const latestJob = await this.latestJobForRun(input.runId.trim());
      return latestJob ? { ...status, latestJob } : status;
    }
    if (typeof input.issueNumber === "number" && Number.isInteger(input.issueNumber)) {
      const resolved = await this.resolveRunForIssue(input.issueNumber);
      if (!resolved.run) {
        throw new FactoryError({
          code: "run_not_found",
          message: `No run exists for issue #${input.issueNumber} yet. Use factory_list_tasks to inspect the board.`,
        });
      }
      return this.statusForRun(resolved.run.id);
    }
    throw new FactoryError({
      code: "status_target_missing",
      message: "get_status needs jobId, runId or issueNumber",
    });
  }

  async wait(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rawTimeout = typeof input.timeoutSeconds === "number" && Number.isFinite(input.timeoutSeconds)
      ? input.timeoutSeconds
      : 20;
    const timeoutMs = Math.max(50, Math.min(30, rawTimeout) * 1000);
    if (typeof input.jobId === "string" && input.jobId.trim()) {
      const job = this.jobs.get(input.jobId.trim());
      if (!job) throw new FactoryError({ code: "job_not_found", message: `Unknown job: ${input.jobId}` });
      const finished = await this.waitUntil(() => job.status === "done" || job.status === "error", timeoutMs);
      return {
        timedOut: !finished,
        ...(await this.statusForJob(job.id)),
      };
    }
    let runId: string | undefined;
    if (typeof input.runId === "string" && input.runId.trim()) {
      runId = input.runId.trim();
    } else if (typeof input.issueNumber === "number" && Number.isInteger(input.issueNumber)) {
      const resolved = await this.resolveRunForIssue(input.issueNumber);
      runId = resolved.run?.id;
      if (!runId) {
        throw new FactoryError({
          code: "run_not_found",
          message: `No run exists for issue #${input.issueNumber} yet`,
        });
      }
    }
    if (!runId) {
      throw new FactoryError({ code: "wait_target_missing", message: "wait needs jobId, runId or issueNumber" });
    }
    const initial = await this.statusForRun(runId, { observeMerge: false });
    const signature = JSON.stringify(initial);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.hasActiveJob()) {
        await this.waitForNotification(Math.min(150, Math.max(1, deadline - Date.now())));
        const current = await this.statusForRun(runId, { observeMerge: false });
        if (JSON.stringify(current) !== signature) {
          return { timedOut: false, ...current };
        }
      } else {
        return { timedOut: false, ...(await this.statusForRun(runId)) };
      }
    }
    return { timedOut: true, ...(await this.statusForRun(runId, { observeMerge: false })) };
  }

  async takeTask(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const issueNumber = input.issueNumber;
    if (typeof issueNumber !== "number" || !Number.isInteger(issueNumber) || issueNumber <= 0) {
      throw new FactoryError({ code: "take_task_invalid", message: "take_task needs a positive integer issueNumber" });
    }
    const actor = typeof input.actor === "string" && input.actor.trim() ? input.actor.trim() : "agent-user";
    const { config, github } = await this.prepare();
    const items = await github.getProjectItems(config.project.github_project.number);
    const boardItem = items.find((item) => item.issueNumber === issueNumber);
    if (!boardItem) {
      throw new FactoryError({
        code: "project_item_not_found",
        message: `Issue #${issueNumber} is not on the configured GitHub Project board`,
      });
    }
    const stage = resolveProjectItemStatus(boardItem, config.project.github_project.status_columns);
    if (stage !== PROJECT_STATUS.ready) {
      throw new FactoryError({
        code: "task_not_ready",
        message: `Issue #${issueNumber} is in column "${boardItem.status}" (stage: ${stage ?? "unmapped"}), not in the Ready stage. Move it to Ready first.`,
        details: { issueNumber, stage, column: boardItem.status, requiredStage: PROJECT_STATUS.ready },
      });
    }
    const issue = await github.getIssue(issueNumber);
    if (issue.state === "CLOSED") {
      throw new FactoryError({ code: "issue_closed", message: `Issue #${issueNumber} is closed` });
    }
    const active = await this.withUnlocked((context) => {
      const row = context.database.prepare(
        "SELECT id FROM work_items WHERE project_id = ? AND github_issue_number = ?",
      ).get(config.project.id, issueNumber) as { id?: string } | undefined;
      return row?.id ? context.repository.getActiveRun(row.id) : null;
    });
    if (active) {
      throw new FactoryError({
        code: "run_already_active",
        message: `Issue #${issueNumber} already has an active run in state ${active.state}`,
        details: { issueNumber, runId: active.id, state: active.state },
      });
    }
    const pending = [...this.jobs.values()].find(
      (job) => job.issueNumber === issueNumber && (job.status === "queued" || job.status === "running"),
    );
    if (pending) return { accepted: true, issueNumber, job: this.jobView(pending) };
    const job = this.enqueue(
      "take_task",
      (context) => executeWork(context, { issue: issueNumber, authorize: true, actor }, this.workDependencies),
      { issueNumber },
    );
    return {
      accepted: true,
      issueNumber,
      job,
    };
  }

  async answerQuestions(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const requestId = typeof input.requestId === "string" ? input.requestId.trim() : "";
    if (!requestId) throw new FactoryError({ code: "answer_request_missing", message: "answer_questions needs requestId" });
    const actor = typeof input.actor === "string" && input.actor.trim() ? input.actor.trim() : "agent-user";
    const batch = await this.withUnlocked((context) => new QuestionService(context.database, context.workflow).repository.get(requestId));
    const answers = parseAnswerInput(input.answers, batch);
    await this.withUnlocked((context) => {
      const service = new QuestionService(context.database, context.workflow);
      service.submitAnswers({ requestId, answers, actorId: actor });
    });
    if (batch.runId) {
      const job = this.enqueue(
        "answer_questions",
        (context) => executeWork(context, { runId: batch.runId!, actor }, this.workDependencies),
        { runId: batch.runId },
      );
      return { answered: true, requestId, runId: batch.runId, job };
    }
    if (!batch.workItemId) {
      throw new FactoryError({ code: "question_request_orphaned", message: `Question batch ${requestId} is not attached to a run or work item` });
    }
    const workItemId = batch.workItemId;
    const job = this.enqueue(
      "answer_questions",
      async (context) => {
        const result = await executeIntakeDraft(context, { workItemId }, this.preRunDependencies());
        const questions = new QuestionService(context.database, context.workflow).repository.findActiveForIntake(workItemId);
        return {
          ...result,
          ...(questions ? { questionRequest: questionView(questions) } : {}),
        };
      },
    );
    return { answered: true, requestId, workItemId, job };
  }

  private preRunDependencies() {
    return {
      ...(this.dependencies.providerFactory ? { providerFactory: this.dependencies.providerFactory } : {}),
      ...(this.dependencies.github ? { github: this.dependencies.github } : {}),
    };
  }

  async createTask(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const request = typeof input.request === "string" ? input.request.trim() : "";
    if (!request) throw new FactoryError({ code: "intake_request_missing", message: "create_task needs request text" });
    const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : undefined;
    const job = this.enqueue(
      "create_task",
      async (context) => {
        const result = await executeIntakeDraft(context, { request, ...(title ? { title } : {}) }, this.preRunDependencies());
        const questions = new QuestionService(context.database, context.workflow).repository.findActiveForIntake(result.workItem.id);
        return {
          ...result,
          ...(questions ? { questionRequest: questionView(questions) } : {}),
        };
      },
    );
    return { accepted: true, job };
  }

  async publishTask(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const workItemId = typeof input.workItemId === "string" ? input.workItemId.trim() : "";
    if (!workItemId) throw new FactoryError({ code: "publish_task_invalid", message: "publish_task needs workItemId" });
    const labels = isAgentClientList(input.labels) ? input.labels : undefined;
    const job = this.enqueue(
      "publish_task",
      async (context) => {
        const workItem = await executeIntakeApprove(context, {
          workItemId,
          ...(labels ? { labels } : {}),
        }, this.preRunDependencies());
        return { workItem: workItemView(workItem) };
      },
    );
    return { accepted: true, workItemId, job };
  }

  async confirmPreview(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const runId = typeof input.runId === "string" ? input.runId.trim() : "";
    if (!runId) throw new FactoryError({ code: "run_id_missing", message: "confirm_preview needs runId" });
    const actor = typeof input.actor === "string" && input.actor.trim() ? input.actor.trim() : "agent-user";
    const state = await this.withUnlocked((context) => {
      const run = context.repository.getRun(runId);
      if (run.state !== "preview" && run.state !== "local_approval") {
        throw new FactoryError({
          code: "preview_confirmation_invalid",
          message: `Run ${runId} is in ${run.state}, not in preview or awaiting local approval`,
        });
      }
      return run.state;
    });
    const job = this.enqueue(
      "confirm_preview",
      (context) => executeWork(context, { runId, confirmPreview: true, actor }, this.workDependencies),
      { runId },
    );
    return { accepted: true, runId, previousState: state, job };
  }

  async approveLocalAction(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const runId = typeof input.runId === "string" ? input.runId.trim() : "";
    if (!runId) throw new FactoryError({ code: "run_id_missing", message: "approve_local needs runId" });
    const actor = typeof input.actor === "string" && input.actor.trim() ? input.actor.trim() : "agent-user";
    await this.withUnlocked((context) => {
      const run = context.repository.getRun(runId);
      if (run.state !== "local_approval") {
        throw new FactoryError({
          code: "invalid_approval_state",
          message: `Run ${runId} is in ${run.state}, not in local_approval`,
        });
      }
    });
    const job = this.enqueue(
      "approve_local",
      async (context) => {
        await approveLocal(context, runId, actor);
        return executeWork(context, { runId, actor }, this.workDependencies);
      },
      { runId },
    );
    return { accepted: true, runId, job };
  }

  async resumeRun(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const runId = typeof input.runId === "string" ? input.runId.trim() : "";
    if (!runId) throw new FactoryError({ code: "run_id_missing", message: "resume_run needs runId" });
    const actor = typeof input.actor === "string" && input.actor.trim() ? input.actor.trim() : "agent-user";
    const state = await this.withUnlocked((context) => {
      const run = context.repository.getRun(runId);
      if (run.state === "done") {
        throw new FactoryError({ code: "run_already_done", message: `Run ${runId} is already done` });
      }
      if (run.state === "cancelled") {
        throw new FactoryError({ code: "run_cancelled", message: `Run ${runId} is cancelled` });
      }
      return run.state;
    });
    const job = this.enqueue(
      "resume_run",
      async (context) => {
        const run = context.repository.getRun(runId);
        if (run.state === "paused") context.workflow.resume(runId);
        if (run.state === "blocked") context.workflow.unblock(runId);
        return executeWork(context, { runId, actor }, this.workDependencies);
      },
      { runId },
    );
    return { accepted: true, runId, previousState: state, job };
  }
}
