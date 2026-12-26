import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { StubGitHubProvider } from "../src/adapters/github/index.js";
import { approveLocal } from "../src/cli/run-command.js";
import { openCliContext, type CliContext, type CliRuntime } from "../src/cli/runtime.js";
import { executeWork, nextAction, type WorkDependencies } from "../src/cli/work-command.js";
import type { RunRecord } from "../src/persistence/runs.js";
import { createEnvironment, type ProcessLauncher, type StartedProcess } from "../src/environments/index.js";
import { conformingBehaviours } from "../src/evals/index.js";
import { GitRepository } from "../src/git/git-repository.js";
import { writeProjectConfiguration } from "../src/setup/index.js";
import { approvedReview, technicalBehaviour, userBehaviour } from "./helpers/documentation.js";
import { RoleProvider } from "./helpers/providers.js";
import { createTestRepository, createTestWorkspace } from "./helpers/workspace.js";

const CRITERION = "The file answer.txt contains the text 42";

class EvalLauncher implements ProcessLauncher {
  start(): StartedProcess {
    return { pid: 4242, stop: async () => undefined };
  }
}

interface Fixture {
  context: CliContext;
  dependencies: WorkDependencies;
  github: StubGitHubProvider;
  /** Simulates a process restart: drops the lock and reopens the Core context. */
  reopen(): Promise<CliContext>;
  release(): Promise<void>;
}

async function prepared(): Promise<Fixture> {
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
  const context = await openCliContext(runtime);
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

  const provider = new RoleProvider({
    ...conformingBehaviours(),
    docs_user: userBehaviour(),
    docs_technical: technicalBehaviour(),
    docs_review: approvedReview,
  });
  const github = new StubGitHubProvider();
  let current = context;

  return {
    get context() {
      return current;
    },
    github,
    dependencies: { providerFactory: () => provider, github, environment },
    reopen: async () => {
      if (current.database.open) current.database.close();
      await current.release();
      current = await openCliContext(runtime);
      return current;
    },
    release: async () => {
      if (current.database.open) current.database.close();
      await current.release();
      await workspace.cleanup();
    },
  };
}

describe("factory work", () => {
  it("starts a run on an authorized work item and stops at the local approval gate", async () => {
    const fixture = await prepared();
    try {
      const result = await executeWork(fixture.context, {
        issue: 7,
        title: "Create answer.txt",
        body: "The project must contain a file named answer.txt with the text 42.",
        accept: [CRITERION],
        authorize: true,
      }, fixture.dependencies);

      expect(result).toMatchObject({ state: "local_approval", stop: "human_gate" });
      expect(result.failure).toBeUndefined();
      expect(result.steps).toEqual(["analysis", "build", "qa", "review", "preview", "documentation"]);
      expect(result.next).toContain("approve-local");
      expect(result.routes.map((route) => route.role)).toEqual([
        "build", "qa", "security_review", "review", "docs_user", "docs_technical", "docs_review",
      ]);
      expect(result.routes.every((route) => route.profile === "scripted")).toBe(true);

      const run = fixture.context.repository.getRun(result.runId);
      expect(run.state).toBe("local_approval");
      const documentationAttempt = fixture.context.database
        .prepare("SELECT role, model, status FROM attempts WHERE run_id = ? AND role = 'docs_user'")
        .get(result.runId) as { role: string; model: string; status: string };
      // The documentation lane has no explicit model: it uses the model the provider offers.
      expect(documentationAttempt).toMatchObject({ role: "docs_user", model: "stub-model", status: "succeeded" });

      // The documentation commit moved HEAD; the preview confirmation carries over so local approval works.
      const approved = await approveLocal(fixture.context, result.runId, "user-1");
      expect(approved.state).toBe("test_integration");
      expect(fixture.context.database.prepare("SELECT kind, actor_id FROM approvals WHERE run_id = ?").get(result.runId))
        .toMatchObject({ kind: "local", actor_id: "user-1" });
    } finally {
      await fixture.release();
    }
  });

  it("imports a published issue from GitHub, acceptance checklist included", async () => {
    const fixture = await prepared();
    try {
      const issue = await fixture.github.createIssue({
        title: "Create answer.txt",
        body: [
          "The project must contain a file named answer.txt with the text 42.",
          "",
          "## Acceptance criteria",
          "",
          "- [ ] The file answer.txt contains the text 42",
        ].join("\n"),
        labels: [],
      }, { run_id: "seed", idempotency_key: "seed:create-issue", request_hash: "a".repeat(64) });

      const result = await executeWork(fixture.context, { issue: issue.number, authorize: true }, fixture.dependencies);
      expect(result).toMatchObject({ state: "local_approval", stop: "human_gate" });
      const stored = fixture.context.repository.getWorkItemByIssue("portal", issue.number) as Record<string, unknown>;
      expect(stored.title).toBe("Create answer.txt");
      expect(stored.body).toContain("The project must contain a file named answer.txt");
      expect(JSON.parse(String(stored.acceptance_criteria_json))).toEqual([CRITERION]);
      const prompt = fixture.context.database.prepare("SELECT input_json FROM attempts WHERE run_id = ? AND role = 'build'").get(result.runId) as { input_json: string };
      expect(prompt.input_json).toContain(CRITERION);
    } finally {
      await fixture.release();
    }
  });

  it("refuses a work item that is not imported, has no criteria or is not authorized", async () => {
    const fixture = await prepared();
    try {
      await expect(executeWork(fixture.context, { issue: 8, title: "No criteria" }, fixture.dependencies))
        .rejects.toMatchObject({ code: "work_item_criteria_missing" });

      await expect(executeWork(fixture.context, {}, fixture.dependencies))
        .rejects.toMatchObject({ code: "work_argument_missing" });

      const unauthorized = executeWork(fixture.context, { issue: 9, title: "Not authorized", accept: [CRITERION] }, fixture.dependencies);
      await expect(unauthorized).rejects.toMatchObject({ code: "preflight_failed" });
      await unauthorized.catch((error: { details?: { checks?: Array<{ id: string; status: string }> } }) => {
        expect(error.details?.checks).toContainEqual(expect.objectContaining({ id: "ready_authorized", status: "failed" }));
      });
    } finally {
      await fixture.release();
    }
  });

  it("explains why a review is stopped instead of suggesting a blind retry", () => {
    const next = nextAction(
      { id: "run-1", state: "review" } as RunRecord,
      "reviewer conclusion: changes_requested",
    );
    expect(next).toContain("Review did not approve the current HEAD");
    expect(next).toContain("reviewer conclusion: changes_requested");
    expect(next).toContain("Fix the review findings or human decision");
    expect(next).toContain("factory work --run run-1");
  });

  it("does not describe a technical failure as review findings", () => {
    const next = nextAction(
      { id: "run-1", state: "review" } as RunRecord,
      "attempt_already_active: Run run-1 already has an active attempt",
      { code: "attempt_already_active", message: "Run run-1 already has an active attempt" },
    );
    expect(next).toContain("previous attempt is still marked active");
    expect(next).toContain("retry after recovery");
    expect(next).toContain("factory work --run run-1");
    expect(next).not.toContain("Fix the review findings");

    const generic = nextAction(
      { id: "run-1", state: "qa" } as RunRecord,
      "provider_rate_limited: slow down",
      { code: "provider_rate_limited", message: "slow down" },
    );
    expect(generic).toContain("provider_rate_limited");
    expect(generic).toContain("Resolve the failure");
    expect(generic).not.toContain("Fix the review findings");
  });

  it("recovers attempts left by an interrupted process when the Core lock is reacquired and continues the run", async () => {
    const fixture = await prepared();
    try {
      const initial = await executeWork(fixture.context, {
        issue: 12,
        title: "Create answer.txt",
        body: "The project must contain a file named answer.txt with the text 42.",
        accept: [CRITERION],
        authorize: true,
      }, fixture.dependencies);
      expect(initial.state).toBe("local_approval");

      const projectId = "portal";
      fixture.context.repository.createWorkItem({
        id: "issue-13",
        projectId,
        githubIssueNumber: 13,
        title: "Recovered run",
        body: "The project must contain a file named answer.txt with the text 42.",
        acceptanceCriteria: [CRITERION],
      });
      fixture.context.repository.createRun({
        id: "run-crash",
        workItemId: "issue-13",
        projectId,
        baseBranch: "master",
        testBranch: "test",
        baseSha: fixture.context.repository.getRun(initial.runId).baseSha,
        skillBundleVersion: "skills-test",
        policyVersion: "policy-test",
        configHash: "f".repeat(64),
      });
      const git = new GitRepository({ repositoryPath: fixture.context.runtime.cwd });
      await git.createWorktree({
        worktreePath: git.worktreePathFor("run-crash"),
        branch: "factory/run-crash",
        baseBranch: "master",
      });
      fixture.context.workflow.dispatch("PREFLIGHT_PASSED", "run-crash");
      fixture.context.repository.completeAnalysis("run-crash", "Recovered analysis");
      const attemptBase = {
        runId: "run-crash",
        role: "build",
        provider: "role-provider",
        model: "stub-model",
        skillVersions: {},
        input: {},
      };
      fixture.context.repository.createAttempt({ id: "attempt-crashed", ordinal: 1, ...attemptBase });
      fixture.context.repository.startAttempt("run-crash", "attempt-crashed");
      fixture.context.repository.createAttempt({ id: "attempt-orphan", ordinal: 2, ...attemptBase });
      expect(fixture.context.repository.getRun("run-crash").activeAttemptId).toBe("attempt-crashed");

      await fixture.reopen();
      expect(fixture.context.repository.getRun("run-crash").activeAttemptId).toBeNull();
      const recovered = fixture.context.database.prepare(
        "SELECT id, status, error_code, ended_at FROM attempts WHERE run_id = 'run-crash' ORDER BY ordinal",
      ).all();
      expect(recovered).toEqual([
        expect.objectContaining({
          id: "attempt-crashed", status: "failed", error_code: "interrupted_process_exit", ended_at: expect.any(String),
        }),
        expect.objectContaining({
          id: "attempt-orphan", status: "failed", error_code: "interrupted_process_exit", ended_at: expect.any(String),
        }),
      ]);

      const resumed = await executeWork(fixture.context, { runId: "run-crash" }, fixture.dependencies);
      expect(resumed.failure).toBeUndefined();
      expect(resumed).toMatchObject({ runId: "run-crash", state: "local_approval", stop: "human_gate" });
      expect(resumed.steps).toEqual(expect.arrayContaining(["build", "qa", "review", "preview", "documentation"]));
      const latestBuild = fixture.context.database.prepare(
        "SELECT status FROM attempts WHERE run_id = 'run-crash' AND role = 'build' ORDER BY ordinal DESC LIMIT 1",
      ).get();
      expect(latestBuild).toMatchObject({ status: "succeeded" });
    } finally {
      await fixture.release();
    }
  });

  it("continues a run at a human gate without acting on its own", async () => {
    const fixture = await prepared();
    try {
      const first = await executeWork(fixture.context, {
        issue: 11, title: "Create answer.txt", accept: [CRITERION], authorize: true,
      }, fixture.dependencies);
      expect(first.state).toBe("local_approval");

      const again = await executeWork(fixture.context, { runId: first.runId }, fixture.dependencies);
      expect(again).toMatchObject({ runId: first.runId, state: "local_approval", stop: "human_gate", steps: [] });
      expect(again.next).toContain("approve-local");

      const reconfirmed = await executeWork(fixture.context, { runId: first.runId, confirmPreview: true }, fixture.dependencies);
      expect(reconfirmed).toMatchObject({ runId: first.runId, state: "local_approval", stop: "human_gate" });

      fixture.context.workflow.pause(first.runId, "test");
      await expect(executeWork(fixture.context, { runId: first.runId, confirmPreview: true }, fixture.dependencies))
        .rejects.toMatchObject({ code: "preview_confirmation_invalid" });
      fixture.context.workflow.resume(first.runId);

      await expect(executeWork(fixture.context, { runId: "run-that-does-not-exist" }, fixture.dependencies))
        .rejects.toThrow();
    } finally {
      await fixture.release();
    }
  });
});
