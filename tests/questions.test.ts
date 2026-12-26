import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentRunner } from "../src/agents/index.js";
import { StubGitHubProvider } from "../src/adapters/github/stub-github-provider.js";
import { openCliContext, type CliContext, type CliRuntime } from "../src/cli/runtime.js";
import { executeAnswer, executeQuestionsList } from "../src/cli/answer-command.js";
import { executeIntakeDraft } from "../src/cli/pre-run-commands.js";
import { executeWork, type WorkDependencies } from "../src/cli/work-command.js";
import { executeWorkerPass } from "../src/cli/worker-command.js";
import { createEnvironment, type ProcessLauncher, type StartedProcess } from "../src/environments/index.js";
import { conformingBehaviours } from "../src/evals/index.js";
import { QuestionService } from "../src/questions/index.js";
import { projectStatusForRun } from "../src/projects/index.js";
import { writeProjectConfiguration } from "../src/setup/index.js";
import type { TaskEnvelope } from "../src/contracts/generated/task-envelope.js";
import { approvedReview, technicalBehaviour, userBehaviour } from "./helpers/documentation.js";
import { createDatabaseHarness } from "./helpers/database.js";
import { RoleProvider, attempt, type RoleBehaviour } from "./helpers/providers.js";
import { createTestRepository, createTestWorkspace } from "./helpers/workspace.js";
import { taskFor } from "./helpers/agents.js";

const CRITERION = "The file answer.txt contains the text 42";

class EvalLauncher implements ProcessLauncher {
  start(): StartedProcess {
    return { pid: 4242, stop: async () => undefined };
  }
}

async function prepared(extraBehaviours: Partial<Record<TaskEnvelope["role"], RoleBehaviour>> = {}) {
  const workspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(workspace);
  await writeProjectConfiguration(repositoryPath, {
    id: "portal",
    name: "Portal",
    repository: "example-org/portal",
    githubProject: 1,
    verification: [{ id: "answer", command: "test -f answer.txt" }],
    preview: {
      adapter: "existing_command",
      command: ["eval-preview"],
      url: "http://127.0.0.1:4321",
      healthPath: "/health",
      reuseRunning: false,
      startIfNeeded: true,
    },
  });
  await writeFile(resolve(repositoryPath, ".factory/local.json"), JSON.stringify({
    schema_version: 1,
    providers: { default_profile: "scripted", profiles: { scripted: { provider: "opencode", model: "stub-model" } } },
  }), "utf8");
  const runtime: CliRuntime = {
    cwd: repositoryPath,
    env: { FACTORY_HOME: workspace.factoryHome },
    stdout: () => undefined,
    stderr: () => undefined,
  };
  const context: CliContext = await openCliContext(runtime);
  const environment = await createEnvironment({
    adapter: "existing_command",
    reuse_running: false,
    start_if_needed: true,
    stop_policy: "only_owned",
    url: "http://127.0.0.1:4321",
    healthcheck: { path: "/health", expected_status: 200, timeout_seconds: 1 },
    config: { command: ["eval-preview"], start_timeout_seconds: 2 },
  }, {
    fetch: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
    launcher: new EvalLauncher(),
  });
  const behaviours = { ...conformingBehaviours(), ...extraBehaviours };
  const provider = new RoleProvider({
    ...behaviours,
    docs_user: userBehaviour(),
    docs_technical: technicalBehaviour(),
    docs_review: approvedReview,
  });
  const github = new StubGitHubProvider("example-org/portal");
  const dependencies: WorkDependencies = { providerFactory: () => provider, github, environment };
  return {
    workspace,
    context,
    github,
    provider,
    dependencies,
    release: async () => {
      context.database.close();
      await context.release();
      await workspace.cleanup();
    },
  };
}

async function createRemoteIssue(fixture: Awaited<ReturnType<typeof prepared>>, index: number): Promise<number> {
  const issue = await fixture.github.createIssue({
    title: `Create answer.txt ${index}`,
    body: `Write the file.\n\n## Acceptance criteria\n\n- [ ] ${CRITERION}`,
    labels: [],
  }, { run_id: "seed", idempotency_key: `seed:issue:${index}`, request_hash: "a".repeat(64) });
  return issue.number;
}

const analysisReady = {
  brief: "Build answer.txt containing 42.",
  decisions: ["Use plain text with the requested content"],
  research: [{ question: "What format?", sources: ["issue body"], conclusion: "Plain text" }],
};

describe("question batches and contracts", () => {
  it("validates answers, submits once and resumes waiting_input atomically", async () => {
    const harness = await createDatabaseHarness();
    try {
      harness.workflow.dispatch("PREFLIGHT_PASSED", "run-1");
      const service = new QuestionService(harness.database, harness.workflow);
      const batch = service.createForRun(harness.workflow.getRun("run-1"), "analysis", [
        { question: "Which delimiter?", recommended_answer: "Comma" },
        { question: "Skip empty rows?" },
      ], "Need format decisions");
      harness.workflow.waitForInput("run-1", "analysis questions");
      expect(projectStatusForRun(harness.workflow.getRun("run-1"))).toBe("in_progress");
      expect(service.repository.listOpenInbox("project-1")).toHaveLength(1);

      expect(() => service.submitAnswers({ requestId: batch.id, answers: [{ questionId: "q1", answer: "Comma" }] }))
        .toThrowError(expect.objectContaining({ code: "question_answer_missing" }));
      expect(() => service.submitAnswers({
        requestId: batch.id,
        answers: [{ questionId: "q1", answer: "Comma" }, { questionId: "q2", answer: "Yes" }, { questionId: "unknown", answer: "x" }],
      })).toThrowError(expect.objectContaining({ code: "question_answer_unknown" }));

      service.submitAnswers({
        requestId: batch.id,
        answers: [{ questionId: "q1", answer: " Semicolon " }, { questionId: "q2", answer: "Yes" }],
      });
      expect(service.repository.get(batch.id).answers?.[0]?.answer).toBe("Semicolon");
      expect(() => service.submitAnswers({
        requestId: batch.id,
        answers: [{ questionId: "q1", answer: "Again" }, { questionId: "q2", answer: "No" }],
      })).toThrowError(expect.objectContaining({ code: "question_request_not_open" }));
      // While answers are submitted but not yet resumed, a second batch cannot be created for the run.
      expect(service.createForRun(harness.workflow.getRun("run-1"), "analysis", [{ question: "Another?" }], "again").id).toBe(batch.id);

      expect(service.resumeSubmittedRun("run-1")).toBe(true);
      expect(harness.workflow.getRun("run-1")).toMatchObject({ state: "building", resumeState: null });
      expect(service.repository.get(batch.id).status).toBe("resumed");
      expect(service.resumeSubmittedRun("run-1")).toBe(false);
      expect(service.repository.listOpenInbox("project-1")).toHaveLength(0);
    } finally {
      await harness.cleanup();
    }
  });

  it("AgentRunner accepts needs_input without the full role result and rejects needs_input without questions", async () => {
    const harness = await createDatabaseHarness();
    try {
      harness.workflow.dispatch("PREFLIGHT_PASSED", "run-1");
      const runner = new AgentRunner(harness.repository, { roleResultSchemas: { build: "build-result.schema.json" } });
      const asking = new RoleProvider({
        build: (task) => attempt(task, { status: "needs_input", questions: [{ question: "Should I overwrite?"}] }),
      });
      const result = await runner.execute({
        provider: asking,
        task: taskFor("build"),
        skillVersions: { build: "1.1.0" },
      });
      expect(result.status).toBe("needs_input");
      expect(harness.repository.getRun("run-1").state).toBe("building");

      const broken = new RoleProvider({
        build: (task) => attempt(task, { status: "needs_input" }),
      });
      await expect(runner.execute({
        provider: broken,
        task: { ...taskFor("build"), task_id: "task-build-broken", attempt_id: "attempt-build-broken" },
        skillVersions: {},
      }))
        .rejects.toMatchObject({ code: "contract_validation_failed" });
    } finally {
      await harness.cleanup();
    }
  });
});

describe("analysis and build clarification flow", () => {
  it("pauses pre-build analysis on questions locally and the worker resumes it with answers", async () => {
    let analysisCalls = 0;
    const fixture = await prepared({
      intake: (task) => {
        analysisCalls += 1;
        if (analysisCalls === 1) {
          return attempt(task, {
            status: "needs_input",
            questions: [
              { question: "Which delimiter?", recommended_answer: "Semicolon", options: ["Semicolon", "Comma"] },
              { question: "Skip empty rows?" },
            ],
          });
        }
        expect(String(task.inputs.clarifications)).toContain("Use semicolons");
        expect(task.prompt).toContain("Use semicolons");
        return attempt(task, { result: analysisReady });
      },
    });
    try {
      const issueNumber = await createRemoteIssue(fixture, 1);
      const started = await executeWork(fixture.context, { issue: issueNumber, authorize: true }, fixture.dependencies);
      expect(started).toMatchObject({ state: "waiting_input", stop: "input_required" });
      const run = fixture.context.repository.getRun(started.runId);
      expect(run).toMatchObject({ resumeState: "building", analysisCompleted: false });
      expect(projectStatusForRun(run)).toBe("in_progress");
      expect((await fixture.github.getProjectItems(1)).find((item) => item.issueNumber === issueNumber)?.status).toBe("In Progress");
      // Local-only by default: no question comments are posted to GitHub.
      expect(await fixture.github.getIssueComments(issueNumber)).toHaveLength(0);

      const inbox = executeQuestionsList(fixture.context, "portal");
      expect(inbox).toHaveLength(1);
      expect(inbox[0]).toMatchObject({ runId: started.runId, issueNumber });

      const saved = await executeAnswer(fixture.context, {
        runId: started.runId,
        answers: ["Use semicolons", "Yes, skip them"],
        noRun: true,
      }, fixture.dependencies);
      expect(saved).toMatchObject({ answered: true, runId: started.runId, state: "waiting_input" });
      expect(fixture.context.repository.getRun(started.runId).state).toBe("waiting_input");

      // One worker pass finds the submitted batch and resumes the run without dragging the card again.
      const pass = await executeWorkerPass(fixture.context, fixture.dependencies);
      expect(pass.processed.some((entry) => entry.result.runId === started.runId && entry.result.state === "local_approval")).toBe(true);
      expect(analysisCalls).toBe(2);
      expect(fixture.context.repository.getRun(started.runId)).toMatchObject({ state: "local_approval", analysisCompleted: true });
      expect(fixture.context.database.prepare("SELECT status FROM input_requests").get()).toMatchObject({ status: "resumed" });
    } finally {
      await fixture.release();
    }
  });

  it("mirrors open questions to GitHub only when explicitly enabled", async () => {
    const fixture = await prepared({
      intake: (task) => attempt(task, { status: "needs_input", questions: [{ question: "Comma or semicolon?" }] }),
    });
    try {
      const configPath = resolve(fixture.workspace.root, "repository", ".factory/project.json");
      const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
      config.questions = { github_mirror: true };
      await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

      const issueNumber = await createRemoteIssue(fixture, 4);
      const result = await executeWork(fixture.context, { issue: issueNumber, authorize: true }, fixture.dependencies);
      expect(result.state).toBe("waiting_input");
      const comments = await fixture.github.getIssueComments(issueNumber);
      const mirror = comments.find((comment) => comment.body.includes("Please answer locally"));
      expect(mirror).toBeDefined();
      expect(mirror!.body).toContain("Comma or semicolon?");
      expect(mirror!.body).toContain(`factory answer --run ${result.runId}`);
    } finally {
      await fixture.release();
    }
  });

  it("supports factory work --interactive answers inline in the terminal", async () => {
    let analysisCalls = 0;
    let prompted = 0;
    const fixture = await prepared({
      intake: (task) => {
        analysisCalls += 1;
        if (analysisCalls === 1) {
          return attempt(task, { status: "needs_input", questions: [{ question: "Use RFC 4180?" }] });
        }
        expect(String(task.inputs.clarifications)).toContain("Yes, use RFC 4180");
        return attempt(task, { result: analysisReady });
      },
    });
    try {
      const dependencies: WorkDependencies = {
        ...fixture.dependencies,
        questionPrompter: async (batch) => {
          prompted += 1;
          return batch.questions.map((question) => ({ questionId: question.id, answer: "Yes, use RFC 4180" }));
        },
      };
      const result = await executeWork(fixture.context, {
        issue: 5,
        title: "Create answer.txt",
        body: "Write answer.txt",
        accept: [CRITERION],
        authorize: true,
        interactive: true,
      }, dependencies);
      expect(result).toMatchObject({ state: "local_approval", stop: "human_gate" });
      expect(result.steps).toEqual(["analysis", "build", "qa", "review", "preview", "documentation"]);
      expect(prompted).toBe(1);
      expect(analysisCalls).toBe(2);
    } finally {
      await fixture.release();
    }
  });

  it("resumes build questions without re-running completed analysis", async () => {
    const defaults = conformingBehaviours();
    let analysisCalls = 0;
    let buildCalls = 0;
    const fixture = await prepared({
      intake: (task) => {
        analysisCalls += 1;
        return defaults.intake!(task);
      },
      build: (task) => {
        buildCalls += 1;
        if (buildCalls === 1) {
          return attempt(task, { status: "needs_input", questions: [{ question: "Overwrite existing file?" }] });
        }
        expect(String(task.inputs.clarifications)).toContain("Yes, overwrite");
        return defaults.build!(task);
      },
    });
    try {
      const first = await executeWork(fixture.context, {
        issue: 9,
        title: "Create answer.txt",
        body: "Write answer.txt",
        accept: [CRITERION],
        authorize: true,
      }, fixture.dependencies);
      expect(first).toMatchObject({ state: "waiting_input", stop: "input_required" });
      expect(fixture.context.repository.getRun(first.runId).analysisCompleted).toBe(true);

      const answered = await executeAnswer(fixture.context, { runId: first.runId, answers: ["Yes, overwrite"] }, fixture.dependencies);
      expect(answered).toMatchObject({ answered: true, state: "local_approval", result: { state: "local_approval" } });
      expect(analysisCalls).toBe(1);
      expect(buildCalls).toBe(2);
    } finally {
      await fixture.release();
    }
  });

  it("continues pre-run intake drafts in rounds with persisted answers", async () => {
    let intakeCalls = 0;
    const intakeProvider = new RoleProvider({
      intake: (task) => {
        intakeCalls += 1;
        if (intakeCalls === 1) {
          return attempt(task, {
            result: { outcome: "needs_input", title: "", body: "", acceptance_criteria: [], open_questions: ["Which page is slow?"] },
          });
        }
        expect(String(task.inputs.clarifications)).toContain("The orders page");
        return attempt(task, {
          result: { outcome: "ready_for_approval", title: "Speed up orders", body: "Make orders faster", acceptance_criteria: ["Orders loads in 1s"], open_questions: [] },
        });
      },
    });
    const workspace = await createTestWorkspace();
    const repositoryPath = await createTestRepository(workspace);
    await writeProjectConfiguration(repositoryPath, {
      id: "portal",
      name: "Portal",
      repository: "example-org/portal",
      githubProject: 1,
      verification: [{ command: "pnpm test" }],
    });
    await writeFile(resolve(repositoryPath, ".factory/local.json"), JSON.stringify({
      schema_version: 1,
      providers: { default_profile: "local", profiles: { local: { provider: "opencode", model: "stub-model" } } },
    }), "utf8");
    const runtime: CliRuntime = {
      cwd: repositoryPath,
      env: { FACTORY_HOME: workspace.factoryHome },
      stdout: () => undefined,
      stderr: () => undefined,
    };
    const context = await openCliContext(runtime);
    const dependencies = { github: new StubGitHubProvider("example-org/portal"), providerFactory: () => intakeProvider };
    try {
      const first = await executeIntakeDraft(context, { request: "make it faster" }, dependencies);
      expect(first.outcome).toBe("needs_input");
      const open = executeQuestionsList(context, "portal");
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ runId: null, workItemId: first.workItem.id });

      const answered = await executeAnswer(context, { requestId: String(open[0]!.id), answers: ["The orders page"] }, dependencies);
      expect(answered).toMatchObject({ answered: true, runId: null });
      expect(String(answered.next)).toContain(`factory intake draft --work-item ${first.workItem.id}`);

      const second = await executeIntakeDraft(context, { workItemId: first.workItem.id }, dependencies);
      expect(second.outcome).toBe("ready_for_approval");
      expect(second.workItem.acceptanceCriteria).toEqual(["Orders loads in 1s"]);
      expect(intakeCalls).toBe(2);
      expect(executeQuestionsList(context, "portal")).toHaveLength(0);
      expect(context.database.prepare("SELECT status FROM input_requests").get()).toMatchObject({ status: "resumed" });
    } finally {
      context.database.close();
      await context.release();
      await workspace.cleanup();
    }
  });
});
