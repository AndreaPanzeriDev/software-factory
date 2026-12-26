import { FactoryError } from "../errors/factory-error.js";
import type { InputRequestRecord, QuestionAnswer } from "../persistence/input-requests.js";
import { QuestionService } from "../questions/index.js";
import { executeWork, type WorkDependencies, type WorkResult } from "./work-command.js";
import { createTerminalBatchPrompter } from "./question-prompt.js";
import type { CliContext } from "./runtime.js";

export interface AnswerOptions {
  runId?: string;
  requestId?: string;
  /** Entries either `questionId=value` or positional values in question order. */
  answers?: string[];
  actor?: string;
  noRun?: boolean;
}

export interface AnswerResult {
  answered: boolean;
  requestId: string;
  runId: string | null;
  state?: string;
  result?: WorkResult;
  next?: string;
}

export function parseAnswerEntries(batch: InputRequestRecord, entries: string[]): QuestionAnswer[] {
  if (entries.length !== batch.questions.length && entries.some((entry) => !entry.includes("="))) {
    throw new FactoryError({
      code: "question_answer_invalid",
      message: `Expected ${batch.questions.length} answers (or pass explicit questionId=value for each question)`,
    });
  }
  if (entries.some((entry) => entry.includes("="))) {
    return entries.map((entry) => {
      const separator = entry.indexOf("=");
      if (separator <= 0) throw new FactoryError({ code: "question_answer_invalid", message: `Invalid answer entry: ${entry}` });
      return { questionId: entry.slice(0, separator).trim(), answer: entry.slice(separator + 1) };
    });
  }
  return batch.questions.map((question, index) => ({ questionId: question.id, answer: entries[index] ?? "" }));
}

export async function executeAnswer(
  context: CliContext,
  options: AnswerOptions,
  dependencies: WorkDependencies = {},
): Promise<AnswerResult> {
  const questions = new QuestionService(context.database, context.workflow);
  let batch: InputRequestRecord | undefined;
  if (options.requestId) {
    batch = questions.repository.get(options.requestId);
    if (options.runId && batch.runId !== options.runId) {
      throw new FactoryError({ code: "question_request_mismatch", message: `Batch ${batch.id} does not belong to run ${options.runId}` });
    }
  } else if (options.runId) {
    batch = questions.repository.findOpenForRun(options.runId) ?? undefined;
  } else {
    throw new FactoryError({ code: "answer_argument_missing", message: "answer needs --run or --request" });
  }
  if (!batch) {
    throw new FactoryError({ code: "question_request_not_found", message: `No open question batch found for run ${options.runId}` });
  }

  let answers = options.answers ? parseAnswerEntries(batch, options.answers) : null;
  if (!answers) {
    const prompter = dependencies.questionPrompter ?? createTerminalBatchPrompter();
    answers = await prompter(batch);
  }
  if (!answers || answers.length === 0) {
    return {
      answered: false,
      requestId: batch.id,
      runId: batch.runId,
      ...(batch.runId ? { state: context.workflow.getRun(batch.runId).state } : {}),
      next: "The question batch is still open and was not answered.",
    };
  }

  questions.submitAnswers({ requestId: batch.id, answers, actorId: options.actor ?? "cli-user" });

  if (!batch.runId) {
    const next = batch.workItemId
      ? `factory intake draft --work-item ${batch.workItemId}`
      : "Continue the original draft with its work item id.";
    return { answered: true, requestId: batch.id, runId: null, next };
  }

  if (options.noRun) {
    return {
      answered: true,
      requestId: batch.id,
      runId: batch.runId,
      state: context.workflow.getRun(batch.runId).state,
      next: `Answers saved; resume with: factory work --run ${batch.runId} (or factory sync)`,
    };
  }

  const result = await executeWork(context, {
    runId: batch.runId,
    ...(options.actor ? { actor: options.actor } : {}),
  }, dependencies);
  return { answered: true, requestId: batch.id, runId: batch.runId, state: result.state, result };
}

export function executeQuestionsList(context: CliContext, projectId?: string | null): Array<Record<string, unknown>> {
  const questions = new QuestionService(context.database, context.workflow);
  return questions.repository.listOpenInbox(projectId).map((view) => questions.toInboxItem(view));
}
