import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { StubGitHubProvider } from "../src/adapters/github/stub-github-provider.js";
import type { MergeResult, OperationContext } from "../src/adapters/github/types.js";
import { FactoryControlService } from "../src/mcp/index.js";
import type { ControlDependencies } from "../src/mcp/index.js";
import { createEnvironment } from "../src/environments/index.js";
import { FactoryError } from "../src/errors/factory-error.js";
import { conformingBehaviours } from "../src/evals/index.js";
import { writeProjectConfiguration } from "../src/setup/index.js";
import type { TaskEnvelope } from "../src/contracts/generated/task-envelope.js";
import { approvedReview, technicalBehaviour, userBehaviour } from "./helpers/documentation.js";
import { RoleProvider, attempt, type RoleBehaviour } from "./helpers/providers.js";
import { createTestRepository, createTestWorkspace } from "./helpers/workspace.js";
import type { CliRuntime } from "../src/cli/runtime.js";

const execFileAsync = promisify(execFile);
const CRITERION = "The file answer.txt contains the text 42";

const readyIntake = {
  outcome: "ready_for_approval",
  title: "Add CSV export",
  body: "Users need to export orders as CSV.",
  acceptance_criteria: ["The file answer.txt contains the text 42"],
  open_questions: [],
  kind: "feature",
  complexity: "medium",
};

const analysisReady = {
  brief: "Create answer.txt.",
  decisions: ["Use plain text"],
  research: [{ question: "Format?", sources: ["issue"], conclusion: "plain text" }],
};

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync("git", ["-C", cwd, ...args])).stdout.trim();
}

async function withRemoteClone<T>(workspaceRoot: string, action: (clone: string) => Promise<T>): Promise<T> {
  const clone = await mkdtemp(resolve(workspaceRoot, "github-sim-"));
  await execFileAsync("git", ["clone", "--quiet", resolve(workspaceRoot, "remote.git"), clone]);
  await git(clone, ["config", "user.name", "GitHub"]);
  await git(clone, ["config", "user.email", "github@example.invalid"]);
  return action(clone);
}

async function squashMergeIntoTest(workspaceRoot: string, featureBranch: string): Promise<string> {
  return withRemoteClone(workspaceRoot, async (clone) => {
    await git(clone, ["checkout", "--quiet", "-B", "test", "origin/test"]);
    await git(clone, ["merge", "--quiet", "--squash", `origin/${featureBranch}`]);
    await git(clone, ["commit", "-q", "-m", "Merge test pull request"]);
    const sha = await git(clone, ["rev-parse", "HEAD"]);
    await git(clone, ["push", "--quiet", "origin", "test"]);
    return sha;
  });
}

async function mergeIntoMaster(workspaceRoot: string, featureBranch: string): Promise<string> {
  return withRemoteClone(workspaceRoot, async (clone) => {
    await git(clone, ["checkout", "--quiet", "-B", "master", "origin/master"]);
    await git(clone, ["merge", "--quiet", "--no-ff", `origin/${featureBranch}`, "-m", "Merge production pull request"]);
    const sha = await git(clone, ["rev-parse", "HEAD"]);
    await git(clone, ["push", "--quiet", "origin", "master"]);
    return sha;
  });
}

class EditingGitHub extends StubGitHubProvider {
  constructor(private readonly workspaceRoot: string) {
    super("example-org/portal");
  }

  override async mergeTestPullRequest(number: number, _operation: OperationContext): Promise<MergeResult> {
    const pullRequest = await this.getPullRequest(number);
    if (pullRequest.draft) throw new FactoryError({ code: "gh_command_failed", message: "Pull Request is still a draft" });
    const mergeCommitOid = await squashMergeIntoTest(this.workspaceRoot, pullRequest.headRefName);
    this.simulateHumanMerge(number, mergeCommitOid);
    return { number, state: "MERGED", mergeCommitOid };
  }
}

function op(key: string): OperationContext {
  return { run_id: "seed", idempotency_key: key, request_hash: "a".repeat(64) };
}

async function fixture(options: { draftNeedsInput?: boolean } = {}) {
  const workspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(workspace);
  await git(repositoryPath, ["branch", "test", "master"]);
  await git(repositoryPath, ["push", "--quiet", "origin", "test"]);
  await writeProjectConfiguration(repositoryPath, {
    id: "portal",
    name: "Portal",
    repository: "example-org/portal",
    githubProject: 1,
    verification: [{ id: "answer", command: "test -f answer.txt" }],
    preview: { adapter: "manual", url: "http://127.0.0.1:4321", healthPath: "/health" },
  });
  await writeFile(resolve(repositoryPath, ".factory/local.json"), JSON.stringify({
    schema_version: 1,
    providers: { default_profile: "scripted", profiles: { scripted: { provider: "opencode", model: "stub-model" } } },
  }), "utf8");

  let analysisCalls = 0;
  let draftCalls = 0;
  let answerSeen = false;
  let draftAnswerSeen = false;
  const behaviours: Partial<Record<TaskEnvelope["role"], RoleBehaviour>> = {
    ...conformingBehaviours(),
    intake: (task) => {
      if (task.inputs.phase === "analysis") {
        analysisCalls += 1;
        if (analysisCalls === 1) {
          return attempt(task, {
            status: "needs_input",
            questions: [{ question: "Which delimiter should CSV use?", recommended_answer: "Semicolon", options: ["Semicolon", "Comma"] }],
          });
        }
        answerSeen = String(task.inputs.clarifications).includes("Use semicolons");
        return attempt(task, { result: analysisReady });
      }
      draftCalls += 1;
      if (options.draftNeedsInput) {
        if (draftCalls === 1) {
          return attempt(task, {
            result: {
              outcome: "needs_input",
              title: "",
              body: "",
              acceptance_criteria: [],
              open_questions: ["Which report format?"],
            },
          });
        }
        draftAnswerSeen = String(task.inputs.clarifications).includes("CSV");
        return attempt(task, { result: { ...readyIntake, title: "Add CSV export" } });
      }
      return attempt(task, { result: readyIntake });
    },
    docs_user: userBehaviour(),
    docs_technical: technicalBehaviour(),
    docs_review: approvedReview,
  };
  const provider = new RoleProvider(behaviours);
  const github = new EditingGitHub(workspace.root);
  const environment = await createEnvironment({
    adapter: "manual",
    reuse_running: true,
    start_if_needed: false,
    stop_policy: "never",
    url: "http://127.0.0.1:4321",
    healthcheck: { path: "/health", expected_status: 200, timeout_seconds: 1 },
    config: {},
  }, {
    fetch: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
  });
  const runtime: CliRuntime = {
    cwd: repositoryPath,
    env: { FACTORY_HOME: workspace.factoryHome },
    stdout: () => undefined,
    stderr: () => undefined,
  };
  const dependencies: ControlDependencies = { providerFactory: () => provider, github, environment };
  const control = new FactoryControlService(runtime, dependencies);
  return {
    workspace,
    repositoryPath,
    github,
    control,
    get analysisCalls() { return analysisCalls; },
    get answerSeen() { return answerSeen; },
    get draftAnswerSeen() { return draftAnswerSeen; },
    async boardStatus(issueNumber: number): Promise<string> {
      return (await github.getProjectItems(1)).find((item) => item.issueNumber === issueNumber)?.status ?? "";
    },
    cleanup: () => workspace.cleanup(),
  };
}

async function waitJob(control: FactoryControlService, result: Record<string, unknown>): Promise<Record<string, unknown>> {
  const job = result.job as { id: string };
  expect(job.id).toMatch(/^job-/);
  return control.wait({ jobId: job.id, timeoutSeconds: 10 });
}

describe("agent control plane through MCP-facing service", () => {
  it("runs the full conversational flow: create, publish, take from Ready, question in chat, preview, local approval and merge observation", async () => {
    const f = await fixture();
    try {
      // 1. Create a draft task from a natural-language request.
      const created = await waitJob(f.control, await f.control.createTask({ request: "Users need to export orders as CSV" }));
      const jobResult = (created.job as { result: Record<string, unknown> }).result;
      expect(jobResult.outcome).toBe("ready_for_approval");
      const workItemId = (jobResult.workItem as { id: string }).id;
      expect((jobResult.workItem as { githubIssueNumber: number | null }).githubIssueNumber).toBeNull();

      // 2. Publish only after approval: issue in Backlog, not started.
      const published = await waitJob(f.control, await f.control.publishTask({ workItemId }));
      const issueNumber = (published.job as { result: { workItem: { issueNumber: number } } }).result.workItem.issueNumber;
      expect(issueNumber).toBe(1);
      expect(await f.boardStatus(issueNumber)).toBe("Backlog");
      await expect(f.control.takeTask({ issueNumber })).rejects.toMatchObject({ code: "task_not_ready" });

      // 3. Ready does not auto-start anything; the agent explicitly takes it.
      await f.github.setProjectStatus({ issueNumber, status: "ready" }, op("seed-ready"));
      const taken = await waitJob(f.control, await f.control.takeTask({ issueNumber }));
      expect(taken).toMatchObject({
        run: { state: "waiting_input" },
        nextAction: { kind: "answer_questions", tool: "factory_answer_questions" },
      });
      expect(await f.boardStatus(issueNumber)).toBe("In Progress");
      const runId = (taken.run as { id: string }).id;
      const requestId = (taken.nextAction as { requestId: string }).requestId;
      expect((taken.nextAction as { questions: Array<{ id: string; question: string }> }).questions[0]).toMatchObject({
        id: "q1",
        question: "Which delimiter should CSV use?",
      });

      // 4. User answers in conversation; the tool stores and resumes the run.
      const answered = await waitJob(f.control, await f.control.answerQuestions({
        requestId,
        answers: { q1: "Use semicolons" },
        actor: "andrea",
      }));
      expect(answered).toMatchObject({
        run: { state: "preview" },
        nextAction: { kind: "confirm_preview", tool: "factory_confirm_preview" },
      });
      expect(f.analysisCalls).toBe(2);
      expect(f.answerSeen).toBe(true);

      // 5. Preview confirmation is a separate explicit tool and reaches local approval.
      const confirmed = await waitJob(f.control, await f.control.confirmPreview({ runId, actor: "andrea" }));
      expect(confirmed).toMatchObject({
        run: { state: "local_approval" },
        nextAction: { kind: "approve_local", tool: "factory_approve_local" },
      });

      // 6. Local approval advances to the production PR gate and Review column.
      const approved = await waitJob(f.control, await f.control.approveLocalAction({ runId, actor: "andrea" }));
      expect(approved).toMatchObject({
        run: { state: "awaiting_master_merge" },
        nextAction: { kind: "merge_on_github" },
      });
      expect(await f.boardStatus(issueNumber)).toBe("Review");

      // 7. The human merges on GitHub; status observes the merge through a background job.
      const runRecord = (approved.run as { id: string });
      expect(runRecord.id).toBe(runId);
      const prNumber = (approved.run as { masterPrNumber: number }).masterPrNumber;
      const pr = await f.github.getPullRequest(prNumber);
      const mergeSha = await mergeIntoMaster(f.workspace.root, pr.headRefName);
      f.github.simulateHumanMerge(prNumber, mergeSha);

      const status = await f.control.getStatus({ runId });
      const syncJob = status.syncJob as { id: string } | undefined;
      expect(syncJob?.id).toMatch(/^job-/);
      const completed = await f.control.wait({ jobId: syncJob!.id, timeoutSeconds: 10 });
      expect(completed).toMatchObject({
        run: { state: "done", mergeCommitSha: mergeSha },
        nextAction: null,
      });
      expect(await f.boardStatus(issueNumber)).toBe("Done");
      expect(await f.github.getIssueComments(issueNumber)).toHaveLength(0);
    } finally {
      await f.cleanup();
    }
  }, 60_000);

  it("shows intake questions in the conversation and continues the same draft after answers", async () => {
    const f = await fixture({ draftNeedsInput: true });
    try {
      const created = await waitJob(f.control, await f.control.createTask({ request: "Users need an export" }));
      const createdResult = (created.job as { result: Record<string, unknown> }).result;
      const questionRequest = createdResult.questionRequest as { id: string; questions: Array<{ id: string; question: string }> };
      expect(createdResult.outcome).toBe("needs_input");
      expect(questionRequest.questions[0]).toMatchObject({ id: "q1", question: "Which report format?" });
      const workItemId = (createdResult.workItem as { id: string }).id;

      const answered = await waitJob(f.control, await f.control.answerQuestions({
        requestId: questionRequest.id,
        answers: { q1: "CSV please" },
      }));
      const result = (answered.job as { result: { outcome: string; workItem: { id: string; githubIssueNumber: number | null; title: string } } }).result;
      expect(result.outcome).toBe("ready_for_approval");
      expect(result.workItem).toMatchObject({ id: workItemId, githubIssueNumber: null, title: "Add CSV export" });
      expect(f.draftAnswerSeen).toBe(true);
      expect((await f.github.getProjectItems(1))).toHaveLength(0);
    } finally {
      await f.cleanup();
    }
  }, 30_000);

  it("lists board tasks and refuses jobs when no config exists only with a clear error", async () => {
    const f = await fixture();
    try {
      const issue = await f.github.createIssue({
        title: "Existing task",
        body: `- [ ] ${CRITERION}`,
      }, op("seed-issue"));
      await f.github.setProjectStatus({ issueNumber: issue.number, status: "ready" }, op("seed-status"));
      const listed = await f.control.listTasks();
      expect(listed.tasks).toEqual([
        expect.objectContaining({
          issueNumber: issue.number,
          column: "Ready",
          stage: "ready",
          canTake: true,
        }),
      ]);
      // Not on board -> clear refusal.
      await expect(f.control.takeTask({ issueNumber: 999 })).rejects.toMatchObject({ code: "project_item_not_found" });
    } finally {
      await f.cleanup();
    }
  });
});
