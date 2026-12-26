import { FactoryControlService } from "./control-service.js";
import { FACTORY_AGENT_INSTRUCTIONS } from "./instructions.js";
import { createMcpServer, type McpToolHandler } from "./server.js";
import type { CliRuntime } from "../cli/runtime.js";
import type { ControlDependencies } from "./control-service.js";

const issueNumberSchema = { type: "integer", minimum: 1, description: "GitHub issue number" };
const runIdSchema = { type: "string", description: "Factory run id" };
const jobIdSchema = { type: "string", description: "Background job id returned by an action tool" };
const actorSchema = { type: "string", description: "Human actor recorded for this explicit decision (default agent-user)" };

export function createFactoryMcpTools(control: FactoryControlService): McpToolHandler[] {
  return [
    {
      definition: {
        name: "factory_list_tasks",
        description: "List tasks on the configured GitHub Project board with their column/stage, local run state and open question count.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true, openWorldHint: true },
      },
      call: () => control.listTasks(),
    },
    {
      definition: {
        name: "factory_get_status",
        description: "Show a run's state, work item, open question batch and structured nextAction. Accepts jobId, runId or issueNumber.",
        inputSchema: {
          type: "object",
          properties: {
            jobId: jobIdSchema,
            runId: runIdSchema,
            issueNumber: issueNumberSchema,
          },
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true },
      },
      call: (input) => control.getStatus(input),
    },
    {
      definition: {
        name: "factory_wait",
        description: "Wait until a background job finishes or a run reaches a new state/question/gate, up to timeoutSeconds (max 30). Returns timedOut:true when work is still running; call again.",
        inputSchema: {
          type: "object",
          properties: {
            jobId: jobIdSchema,
            runId: runIdSchema,
            issueNumber: issueNumberSchema,
            timeoutSeconds: { type: "number", exclusiveMinimum: 0, maximum: 30, description: "Maximum seconds to wait (default 20)" },
          },
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true },
      },
      call: (input) => control.wait(input),
    },
    {
      definition: {
        name: "factory_list_questions",
        description: "List question batches open in the inbox, plus already-submitted answers waiting to be resumed.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true },
      },
      call: () => control.listQuestions(),
    },
    {
      definition: {
        name: "factory_create_task",
        description: "Draft a new task from the user's natural-language request using the intake role. Creates no GitHub issue until the draft is explicitly published. May return questionRequest when user decisions are needed.",
        inputSchema: {
          type: "object",
          properties: {
            request: { type: "string", minLength: 1, description: "What the user wants, in their words" },
            title: { type: "string", description: "Optional title" },
          },
          required: ["request"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false },
      },
      call: (input) => control.createTask(input),
    },
    {
      definition: {
        name: "factory_publish_task",
        description: "After the user explicitly approves a reviewed intake draft, create its GitHub issue and place it in the configured backlog column. Call only after explicit user approval.",
        inputSchema: {
          type: "object",
          properties: {
            workItemId: { type: "string", description: "Draft work item id returned by factory_create_task" },
            labels: { type: "array", items: { type: "string" } },
          },
          required: ["workItemId"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false },
      },
      call: (input) => control.publishTask(input),
    },
    {
      definition: {
        name: "factory_take_task",
        description: "Explicit user authorization to start an issue currently in the mapped Ready column: records authorization, starts the run and moves the card to In Progress. Call only when the user explicitly asks to take that task.",
        inputSchema: {
          type: "object",
          properties: {
            issueNumber: issueNumberSchema,
            actor: actorSchema,
          },
          required: ["issueNumber"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      call: (input) => control.takeTask(input),
    },
    {
      definition: {
        name: "factory_answer_questions",
        description: "Submit the user's answers for one question batch (run or intake) and resume the waiting run/draft. Show the questions to the user first and never invent answers.",
        inputSchema: {
          type: "object",
          properties: {
            requestId: { type: "string", description: "Question batch id" },
            answers: {
              anyOf: [
                {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      questionId: { type: "string" },
                      answer: { type: "string" },
                    },
                    required: ["questionId", "answer"],
                    additionalProperties: false,
                  },
                },
                { type: "object", additionalProperties: { type: "string" } },
              ],
              description: "One answer per question, either an array of {questionId, answer} or an object keyed by questionId",
            },
            actor: actorSchema,
          },
          required: ["requestId", "answers"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false },
      },
      call: (input) => control.answerQuestions(input),
    },
    {
      definition: {
        name: "factory_confirm_preview",
        description: "Confirm that the preview environment serves the run's worktree. Call only after the user explicitly confirms the preview is ready.",
        inputSchema: {
          type: "object",
          properties: {
            runId: runIdSchema,
            actor: actorSchema,
          },
          required: ["runId"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false },
      },
      call: (input) => control.confirmPreview(input),
    },
    {
      definition: {
        name: "factory_approve_local",
        description: "Record the user's local approval for a run in local_approval and continue toward test integration and the production pull request. Call only after explicit user approval.",
        inputSchema: {
          type: "object",
          properties: {
            runId: runIdSchema,
            actor: actorSchema,
          },
          required: ["runId"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false },
      },
      call: (input) => control.approveLocalAction(input),
    },
    {
      definition: {
        name: "factory_resume_run",
        description: "Resume an interrupted, paused, blocked or submitted-answer run from its persisted state. Never bypasses human gates or production merge.",
        inputSchema: {
          type: "object",
          properties: {
            runId: runIdSchema,
            actor: actorSchema,
          },
          required: ["runId"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false },
      },
      call: (input) => control.resumeRun(input),
    },
  ];
}

export async function runMcpServer(runtime: CliRuntime, dependencies: ControlDependencies = {}): Promise<void> {
  const control = new FactoryControlService(runtime, dependencies);
  const server = createMcpServer({
    name: "software-factory",
    version: "0.1.0",
    instructions: FACTORY_AGENT_INSTRUCTIONS,
    tools: createFactoryMcpTools(control),
    input: runtime.stdin ?? process.stdin,
    writeLine: runtime.stdout,
    log: (line) => runtime.stderr(`[factory mcp] ${line}`),
  });
  const onAbort = (): void => server.close();
  runtime.abortSignal?.addEventListener("abort", onAbort, { once: true });
  try {
    await server.done;
  } finally {
    runtime.abortSignal?.removeEventListener("abort", onAbort);
  }
}
