import { FactoryError } from "../errors/factory-error.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { FactoryDatabase } from "../persistence/database.js";
import type { RunRepository } from "../persistence/runs.js";
import { SchemaValidator } from "../contracts/schema-validator.js";
import { ProjectAttemptStore, RunAttemptStore, type AttemptStore } from "./attempt-store.js";
import { resolveModelForTask } from "./capabilities.js";
import type { AgentProvider } from "./provider.js";

export type RoleResultSchemas = Partial<Record<TaskEnvelope["role"], string>>;

export const DEFAULT_ROLE_RESULT_SCHEMAS: RoleResultSchemas = {
  intake: "intake-result.schema.json",
  plan: "plan-result.schema.json",
  docs_research: "research-result.schema.json",
};

export interface AgentRunnerOptions {
  validator?: SchemaValidator;
  roleResultSchemas?: RoleResultSchemas;
}

export class BaseAgentRunner {
  private validator: SchemaValidator | undefined;
  private readonly roleResultSchemas: RoleResultSchemas;

  constructor(
    private readonly store: AttemptStore,
    options: AgentRunnerOptions = {},
  ) {
    this.validator = options.validator;
    this.roleResultSchemas = { ...DEFAULT_ROLE_RESULT_SCHEMAS, ...options.roleResultSchemas };
  }

  async execute(input: {
    provider: AgentProvider;
    task: TaskEnvelope;
    model?: string;
    skillVersions: Record<string, string>;
    signal?: AbortSignal;
  }): Promise<AttemptResult> {
    const { provider, task } = input;
    const { ordinal } = this.store.prepare(task);
    // Without an explicit model, the attempt uses the model the provider offers first.
    const model = input.model ?? (await provider.discoverModels())[0]?.model ?? "stub-model";
    await resolveModelForTask(provider, task, model);
    this.store.create({
      id: task.attempt_id,
      scopeId: task.run_id,
      workItemId: task.work_item.id,
      role: task.role,
      ordinal,
      provider: provider.manifest().id,
      model,
      skillVersions: input.skillVersions,
      input: task,
    });
    try {
      this.store.start(task.attempt_id);
    } catch (error) {
      this.store.discard(task.attempt_id);
      throw error;
    }

    const controller = new AbortController();
    let timedOut = false;
    const timeout = task.budget.max_seconds
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, task.budget.max_seconds * 1000)
      : undefined;
    const onExternalAbort = (): void => controller.abort();
    input.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const onProviderAbort = (): void => {
      void provider.cancel(task.attempt_id).catch(() => undefined);
    };
    controller.signal.addEventListener("abort", onProviderAbort, { once: true });

    try {
      const rawResult = await provider.execute(task, {
        signal: controller.signal,
        onEvent: (event) => this.store.emit(task, event),
      });
      const validator = await this.validatorForTask();
      const result = validator.validate<AttemptResult>("attempt-result.schema.json", rawResult);
      if (result.attempt_id !== task.attempt_id) {
        throw new FactoryError({ code: "attempt_id_mismatch", message: "Result attempt ID does not match the task" });
      }
      const roleSchema = this.roleResultSchemas[task.role];
      if (roleSchema && result.status !== "needs_input") {
        if (!result.result) {
          throw new FactoryError({ code: "role_result_missing", message: `Role ${task.role} requires a structured result` });
        }
        result.result = validator.validate(roleSchema, result.result);
      }
      this.store.validateResult(task, result);
      this.store.complete({ attemptId: task.attempt_id, status: "succeeded", output: result });
      return result;
    } catch (error) {
      const code = timedOut ? "attempt_timed_out" : controller.signal.aborted ? "attempt_cancelled" : "agent_execution_failed";
      this.store.complete({
        attemptId: task.attempt_id,
        status: timedOut ? "timed_out" : controller.signal.aborted ? "cancelled" : "failed",
        errorCode: error instanceof FactoryError ? error.code : code,
      });
      if (error instanceof FactoryError) throw error;
      throw new FactoryError({ code, message: `Agent execution failed: ${code}`, cause: error });
    } finally {
      if (timeout) clearTimeout(timeout);
      input.signal?.removeEventListener("abort", onExternalAbort);
      controller.signal.removeEventListener("abort", onProviderAbort);
    }
  }

  private async validatorForTask(): Promise<SchemaValidator> {
    this.validator ??= await SchemaValidator.create();
    return this.validator;
  }
}

/** Executes attempts that belong to a run. */
export class AgentRunner extends BaseAgentRunner {
  constructor(repository: RunRepository, options: AgentRunnerOptions = {}) {
    super(new RunAttemptStore(repository), options);
  }
}

/** Executes intake, planning and research attempts before any run exists. */
export class ProjectAgentRunner extends BaseAgentRunner {
  constructor(database: FactoryDatabase, projectId: string, options: AgentRunnerOptions = {}) {
    super(new ProjectAttemptStore(database, projectId), options);
  }
}
