import { FactoryError } from "../errors/factory-error.js";
import { redactSecrets } from "../logging/redaction.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { FactoryDatabase } from "../persistence/database.js";
import type { RunRepository } from "../persistence/runs.js";
import type { AgentEvent } from "./provider.js";

export type AttemptCompletionStatus = "succeeded" | "failed" | "cancelled" | "timed_out";

export interface AttemptCreateInput {
  id: string;
  scopeId: string;
  workItemId?: string;
  role: string;
  ordinal: number;
  provider: string;
  model: string;
  skillVersions: Record<string, string>;
  input: unknown;
}

/** Persistence boundary for attempts. Run-scoped and project-scoped stores share it. */
export interface AttemptStore {
  prepare(task: TaskEnvelope): { ordinal: number };
  create(input: AttemptCreateInput): void;
  start(attemptId: string): void;
  /** Removes an attempt that was created but could not be started. */
  discard(attemptId: string): void;
  emit(task: TaskEnvelope, event: AgentEvent): void;
  complete(input: { attemptId: string; status: AttemptCompletionStatus; output?: unknown; errorCode?: string }): void;
  validateResult(task: TaskEnvelope, result: AttemptResult): void;
}

export class RunAttemptStore implements AttemptStore {
  constructor(private readonly repository: RunRepository) {}

  prepare(task: TaskEnvelope): { ordinal: number } {
    const run = this.repository.getRun(task.run_id);
    if (run.baseSha !== task.base_sha) {
      throw new FactoryError({ code: "task_run_mismatch", message: "Task base SHA does not match the run" });
    }
    const row = this.repository.database.prepare(
      "SELECT COALESCE(MAX(ordinal), 0) + 1 AS next FROM attempts WHERE run_id = ? AND role = ?",
    ).get(task.run_id, task.role) as { next: number };
    return { ordinal: row.next };
  }

  create(input: AttemptCreateInput): void {
    this.repository.createAttempt({
      id: input.id,
      runId: input.scopeId,
      role: input.role,
      ordinal: input.ordinal,
      provider: input.provider,
      model: input.model,
      skillVersions: input.skillVersions,
      input: input.input,
    });
  }

  start(attemptId: string): void {
    const row = this.repository.database.prepare("SELECT run_id FROM attempts WHERE id = ?").get(attemptId) as { run_id: string } | undefined;
    if (!row) throw new FactoryError({ code: "attempt_not_found", message: `Attempt not found: ${attemptId}` });
    this.repository.startAttempt(row.run_id, attemptId);
  }

  discard(attemptId: string): void {
    this.repository.deleteQueuedAttempt(attemptId);
  }

  emit(task: TaskEnvelope, event: AgentEvent): void {
    const run = this.repository.getRun(task.run_id);
    this.repository.appendEvent(task.run_id, `AGENT_${event.type.toUpperCase()}`, run.state, redactSecrets(event));
  }

  complete(input: { attemptId: string; status: AttemptCompletionStatus; output?: unknown; errorCode?: string }): void {
    const row = this.repository.database.prepare("SELECT run_id FROM attempts WHERE id = ?").get(input.attemptId) as { run_id: string } | undefined;
    if (!row) throw new FactoryError({ code: "attempt_not_found", message: `Attempt not found: ${input.attemptId}` });
    this.repository.completeAttempt({
      runId: row.run_id,
      attemptId: input.attemptId,
      status: input.status,
      ...(input.output === undefined ? {} : { output: input.output }),
      ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
    });
  }

  validateResult(task: TaskEnvelope, result: AttemptResult): void {
    if (task.inputs.phase === "analysis") {
      if (result.head_sha !== task.base_sha) {
        throw new FactoryError({ code: "head_mismatch", message: "Analysis result HEAD must match the run base SHA" });
      }
      return;
    }
    if (task.role !== "build" && this.repository.getRun(task.run_id).headSha !== result.head_sha) {
      throw new FactoryError({ code: "head_mismatch", message: "Result HEAD does not match the run HEAD" });
    }
  }
}

export class ProjectAttemptStore implements AttemptStore {
  constructor(
    private readonly database: FactoryDatabase,
    private readonly projectId: string,
  ) {
    if (!database.prepare("SELECT 1 AS present FROM projects WHERE id = ?").get(projectId)) {
      throw new FactoryError({ code: "project_not_found", message: `Project not found: ${projectId}` });
    }
  }

  prepare(task: TaskEnvelope): { ordinal: number } {
    const row = this.database.prepare(
      "SELECT COALESCE(MAX(ordinal), 0) + 1 AS next FROM project_attempts WHERE project_id = ? AND role = ?",
    ).get(this.projectId, task.role) as { next: number };
    return { ordinal: row.next };
  }

  create(input: AttemptCreateInput): void {
    const knownWorkItem = input.workItemId
      && this.database.prepare("SELECT 1 AS present FROM work_items WHERE id = ? AND project_id = ?").get(input.workItemId, this.projectId)
      ? input.workItemId
      : null;
    this.database.prepare(`INSERT INTO project_attempts (
      id, project_id, work_item_id, role, ordinal, provider, model, skill_versions_json, status, input_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`).run(
      input.id, this.projectId, knownWorkItem, input.role, input.ordinal,
      input.provider, input.model, JSON.stringify(input.skillVersions), JSON.stringify(input.input), new Date().toISOString(),
    );
  }

  start(attemptId: string): void {
    const result = this.database.prepare("UPDATE project_attempts SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'")
      .run(new Date().toISOString(), attemptId);
    if (result.changes !== 1) throw new FactoryError({ code: "attempt_state_conflict", message: `Attempt cannot start: ${attemptId}` });
  }

  discard(attemptId: string): void {
    this.database.prepare("DELETE FROM project_attempts WHERE id = ? AND status = 'queued'").run(attemptId);
  }

  emit(_task: TaskEnvelope, _event: AgentEvent): void {
    // Project-scoped attempts keep no run event stream; telemetry stays in the attempt record.
  }

  complete(input: { attemptId: string; status: AttemptCompletionStatus; output?: unknown; errorCode?: string }): void {
    const result = this.database.prepare(`UPDATE project_attempts SET status = ?, output_json = ?, error_code = ?, ended_at = ?
      WHERE id = ? AND status = 'running'`).run(
      input.status,
      input.output === undefined ? null : JSON.stringify(input.output),
      input.errorCode ?? null,
      new Date().toISOString(),
      input.attemptId,
    );
    if (result.changes !== 1) throw new FactoryError({ code: "attempt_state_conflict", message: `Attempt cannot complete: ${input.attemptId}` });
  }

  validateResult(_task: TaskEnvelope, _result: AttemptResult): void {
    // Project-scoped attempts have no run HEAD to match.
  }
}
