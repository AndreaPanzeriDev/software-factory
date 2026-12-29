import { startUiServer } from "../ui/serve.js";
import { approveLocal } from "./run-command.js";
import { QuestionService } from "../questions/index.js";
import { loadConfig, projectRoot, type CliContext, type CliRuntime } from "./runtime.js";
import { FactoryError } from "../errors/factory-error.js";

export interface UiServeOptions {
  root?: string;
  port?: number;
  readOnly?: boolean;
  signal?: AbortSignal;
}

export interface UiServeDependencies {
  onStarted?: (info: { url: string; dashboardFiles: number; endpoints: string[] }) => void;
}

/**
 * Serves the optional dashboard and Core HTTP API. Answering through the UI stores
 * the batch as submitted; the agent-facing control plane resumes it on the next
 * status/resume call. There is no background worker loop and no automatic task pickup.
 */
export async function executeUiServe(
  runtime: CliRuntime,
  context: CliContext,
  options: UiServeOptions,
  dependencies: UiServeDependencies = {},
): Promise<void> {
  const running = await startUiServer(context.database, {
    root: options.root ?? `${projectRoot(runtime)}/.factory/ui`,
    port: options.port ?? 4317,
    projectId: (await loadConfig(runtime).catch(() => undefined))?.config.project.id ?? null,
    ...(options.readOnly ? {} : {
      actions: {
        approveLocal: (runId: string, actorId: string) => approveLocal(context, runId, actorId),
        pause: (runId: string) => context.workflow.pause(runId, "ui"),
        resume: (runId: string) => context.workflow.resume(runId),
        answer: (runId, input) => {
          const questions = new QuestionService(context.database, context.workflow);
          const batch = questions.repository.get(input.requestId);
          if (batch.runId !== runId) {
            throw new FactoryError({ code: "question_request_mismatch", message: "Question batch belongs to another run" });
          }
          return questions.submitAnswers({
            requestId: input.requestId,
            answers: input.answers,
            ...(input.actorId ? { actorId: input.actorId } : {}),
          });
        },
      },
    }),
  });

  dependencies.onStarted?.({
    url: running.url,
    dashboardFiles: running.dashboard?.files.length ?? 0,
    endpoints: running.dashboard?.endpoints ?? [],
  });

  let finish!: () => void;
  const stopped = new Promise<void>((resolveWait) => {
    finish = resolveWait;
  });
  const handleSignal = (): void => finish();
  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);
  running.server.once("close", handleSignal);
  options.signal?.addEventListener("abort", handleSignal, { once: true });

  try {
    await stopped;
  } finally {
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
    running.server.removeListener("close", handleSignal);
    options.signal?.removeEventListener("abort", handleSignal);
    await running.close().catch(() => undefined);
  }
}
