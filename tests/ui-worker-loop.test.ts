import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { StubGitHubProvider } from "../src/adapters/github/stub-github-provider.js";
import { openCliContext, type CliRuntime } from "../src/cli/runtime.js";
import { executeUiServe } from "../src/cli/ui-serve-command.js";
import { executeWorkerPass, type WorkerDependencies } from "../src/cli/worker-command.js";
import { createEnvironment, type ProcessLauncher, type StartedProcess } from "../src/environments/index.js";
import { conformingBehaviours } from "../src/evals/index.js";
import { writeProjectConfiguration } from "../src/setup/index.js";
import type { TaskEnvelope } from "../src/contracts/generated/task-envelope.js";
import { approvedReview, technicalBehaviour, userBehaviour } from "./helpers/documentation.js";
import { RoleProvider, attempt, type RoleBehaviour } from "./helpers/providers.js";
import { createTestRepository, createTestWorkspace } from "./helpers/workspace.js";

const CRITERION = "The file answer.txt contains the text 42";

class EvalLauncher implements ProcessLauncher {
  start(): StartedProcess {
    return { pid: 4242, stop: async () => undefined };
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

describe("Factory UI with its built-in worker", () => {
  it("picks a Ready card, shows analysis questions on the local API and resumes the run when answered in the browser", async () => {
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

    const github = new StubGitHubProvider("example-org/portal");
    const issue = await github.createIssue({
      title: "Create answer.txt",
      body: `Create answer.txt with 42.\n\n## Acceptance criteria\n\n- [ ] ${CRITERION}`,
    }, { run_id: "seed", idempotency_key: "seed:ui-issue", request_hash: "a".repeat(64) });
    await github.setProjectStatus({ issueNumber: issue.number, status: "ready" }, {
      run_id: "seed",
      idempotency_key: "seed:ui-ready",
      request_hash: "a".repeat(64),
    });

    let analysisCalls = 0;
    const behaviours: Partial<Record<TaskEnvelope["role"], RoleBehaviour>> = {
      ...conformingBehaviours(),
      intake: (task) => {
        analysisCalls += 1;
        if (analysisCalls === 1) {
          return attempt(task, {
            status: "needs_input",
            questions: [{ question: "Confirm the content is 42?", recommended_answer: "Yes, 42" }],
          });
        }
        expect(String(task.inputs.clarifications)).toContain("Yes, write 42");
        return attempt(task, {
          result: { brief: "Write 42 to answer.txt", decisions: ["Content 42 confirmed"], research: [] },
        });
      },
      docs_user: userBehaviour(),
      docs_technical: technicalBehaviour(),
      docs_review: approvedReview,
    };
    const provider = new RoleProvider(behaviours);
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
    const dependencies: WorkerDependencies = { providerFactory: () => provider, github, environment };
    const runtime: CliRuntime = {
      cwd: repositoryPath,
      env: { FACTORY_HOME: workspace.factoryHome },
      stdout: () => undefined,
      stderr: () => undefined,
    };
    const httpContext = await openCliContext(runtime, { lock: false });
    const abort = new AbortController();
    let serverUrl = "";
    let serverError: unknown;
    const serverDone = executeUiServe(runtime, httpContext, {
      port: 0,
      worker: true,
      workerEvery: 30, // Long interval: resumption must be woken by the answer, not the timer.
      signal: abort.signal,
    }, {
      onStarted: ({ url }) => { serverUrl = url; },
      workerPass: async () => {
        // Exactly what the default loop does, but with the test's offline providers/GitHub stub.
        const workerContext = await openCliContext(runtime, { lock: true });
        try {
          await executeWorkerPass(workerContext, dependencies);
        } finally {
          workerContext.database.close();
          await workerContext.release();
        }
      },
    }).catch((error: unknown) => { serverError = error; });

    try {
      while (!serverUrl && !serverError) await sleep(10);
      if (serverError) throw serverError;

      let question: { id: string; runId: string; questions: Array<{ id: string }> } | undefined;
      const deadline = Date.now() + 20_000;
      while (!question && !serverError && Date.now() < deadline) {
        if (serverError) break;
        const inbox = await (await fetch(`${serverUrl}/api/questions`)).json() as { questions: typeof question[] };
        question = inbox.questions[0];
        if (!question) await sleep(50);
      }
      if (serverError) throw serverError;
      expect(question).toBeDefined();
      expect(analysisCalls).toBe(1);
      expect((await github.getProjectItems(1))[0]?.status).toBe("In Progress");

      // Submit answers as the browser widget does, with workerEvery=30s still sleeping.
      const response = await fetch(`${serverUrl}/api/runs/${question!.runId}/actions/answer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: question!.id,
          answers: [{ questionId: question!.questions[0]!.id, answer: "Yes, write 42" }],
          actorId: "browser",
        }),
      });
      expect(response.status).toBe(200);

      let finalState = "";
      while (Date.now() < deadline) {
        const detail = await (await fetch(`${serverUrl}/api/runs/${question!.runId}`)).json() as { run: { state: string } };
        finalState = detail.run.state;
        if (finalState === "local_approval") break;
        await sleep(50);
      }
      expect(finalState).toBe("local_approval");
      expect(analysisCalls).toBe(2);
      expect((await (await fetch(`${serverUrl}/api/questions`)).json() as { questions: unknown[] }).questions).toHaveLength(0);
      expect((await github.getProjectItems(1))[0]?.status).toBe("In Progress");
    } finally {
      abort.abort();
      await serverDone;
      httpContext.database.close();
      await httpContext.release();
      await workspace.cleanup();
    }
  }, 45_000);
});
