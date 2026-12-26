import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli/app.js";
import { openCliContext, type CliRuntime } from "../src/cli/runtime.js";
import { createTestRepository, createTestWorkspace, type TestWorkspace } from "./helpers/workspace.js";

interface CliHarness {
  runtime: CliRuntime;
  output: string[];
  errors: string[];
}

async function createCliHarness(): Promise<{ workspace: TestWorkspace; repository: string; harness: CliHarness }> {
  const workspace = await createTestWorkspace();
  const repository = await createTestRepository(workspace);
  const output: string[] = [];
  const errors: string[] = [];
  return {
    workspace,
    repository,
    harness: {
      output,
      errors,
      runtime: {
        cwd: repository,
        env: { FACTORY_HOME: `${workspace.factoryHome}` },
        stdout: (line) => output.push(line),
        stderr: (line) => errors.push(line),
        fetch: async () => new Response(null, { status: 200 }),
      },
    },
  };
}

function lastJson(lines: string[]): any {
  return JSON.parse(lines.at(-1) ?? "{}");
}

async function initProject(harness: CliHarness): Promise<void> {
  expect(await runCli([
    "init", "--id", "portal", "--name", "Portal", "--repository", "example-org/portal", "--github-project", "1",
  ], harness.runtime)).toBe(0);
}

describe("factory CLI", () => {
  it("exits cleanly on --version and --help", async () => {
    const workspace = await createTestWorkspace();
    try {
      const output: string[] = [];
      const errors: string[] = [];
      const runtime = {
        cwd: workspace.root,
        env: { FACTORY_HOME: workspace.factoryHome },
        stdout: (line: string) => output.push(line),
        stderr: (line: string) => errors.push(line),
      };
      expect(await runCli(["--version"], runtime)).toBe(0);
      expect(await runCli(["--help"], runtime)).toBe(0);
      expect(errors).toEqual([]);
      expect(output).toEqual([]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("initializes, checks and starts the local Core", async () => {
    const { workspace, harness } = await createCliHarness();
    try {
      await initProject(harness);
      expect(await runCli(["doctor"], harness.runtime)).toBe(0);
      expect(lastJson(harness.output).status).toBe("healthy");
      expect(await runCli(["start"], harness.runtime)).toBe(0);
      expect(lastJson(harness.output).status).toBe("ready");
    } finally {
      await workspace.cleanup();
    }
  });

  it("runs stub skills, persists preview evidence and approves across invocations", async () => {
    const { workspace, harness } = await createCliHarness();
    try {
      await initProject(harness);
      expect(await runCli(["run", "--issue", "42", "--preview-ready"], harness.runtime)).toBe(0);
      const started = lastJson(harness.output);
      expect(started.state).toBe("local_approval");
      expect(await runCli(["approve-local", "--run", started.id], harness.runtime)).toBe(0);
      expect(lastJson(harness.output).state).toBe("test_integration");
      expect(await runCli(["status"], harness.runtime)).toBe(0);
      expect(lastJson(harness.output).runs).toHaveLength(1);
      expect(await runCli(["run", "--issue", "42"], harness.runtime)).toBe(0);
      expect(lastJson(harness.output).state).toBe("test_integration");
      expect(lastJson(harness.output).runs).toBeUndefined();
    } finally {
      await workspace.cleanup();
    }
  });

  it("rejects local approval before the preview is confirmed", async () => {
    const { workspace, harness } = await createCliHarness();
    try {
      await initProject(harness);
      await runCli(["run", "--issue", "42"], harness.runtime);
      const started = lastJson(harness.output);
      expect(started.state).toBe("preview");
      expect(await runCli(["approve-local", "--run", started.id], harness.runtime)).toBe(1);
      expect(lastJson(harness.errors).error).toBe("invalid_approval_state");
    } finally {
      await workspace.cleanup();
    }
  });

  it("pauses, resumes and stops without losing run state", async () => {
    const { workspace, harness } = await createCliHarness();
    try {
      await initProject(harness);
      await runCli(["run", "--issue", "42"], harness.runtime);
      const started = lastJson(harness.output);
      expect(await runCli(["pause", "--run", started.id], harness.runtime)).toBe(0);
      expect(lastJson(harness.output).state).toBe("paused");
      expect(await runCli(["resume", "--run", started.id], harness.runtime)).toBe(0);
      expect(lastJson(harness.output).state).toBe("preview");
      expect(await runCli(["stop", "--run", started.id], harness.runtime)).toBe(0);
      expect(lastJson(harness.output).state).toBe("paused");
      expect(lastJson(harness.output).resumeState).toBe("preview");
    } finally {
      await workspace.cleanup();
    }
  });

  it("does not create a second active run for the same issue", async () => {
    const { workspace, harness } = await createCliHarness();
    try {
      await initProject(harness);
      await runCli(["run", "--issue", "42"], harness.runtime);
      const first = lastJson(harness.output);
      await runCli(["run", "--issue", "42"], harness.runtime);
      const second = lastJson(harness.output);
      expect(second.id).toBe(first.id);
      await runCli(["status"], harness.runtime);
      expect(lastJson(harness.output).runs).toHaveLength(1);
    } finally {
      await workspace.cleanup();
    }
  });

  it("prevents two concurrent Core writers and releases the lock", async () => {
    const { workspace, harness } = await createCliHarness();
    const first = await openCliContext(harness.runtime);
    try {
      await expect(openCliContext(harness.runtime)).rejects.toMatchObject({ code: "factory_locked" });
      first.database.close();
      await first.release();
      const second = await openCliContext(harness.runtime);
      second.database.close();
      await second.release();
    } finally {
      if (first.database.open) first.database.close();
      await workspace.cleanup();
    }
  });

  it("recovers interrupted attempts only when a command holds the Core lock", async () => {
    const { workspace, harness } = await createCliHarness();
    const first = await openCliContext(harness.runtime);
    try {
      first.repository.createProject({
        id: "portal",
        name: "Portal",
        repositoryOwner: "example-org",
        repositoryName: "portal",
        repositoryRemote: "https://github.com/example-org/portal",
        githubProjectOwner: "example-org",
        githubProjectNumber: 1,
        config: {},
        configHash: "f".repeat(64),
      });
      first.repository.createWorkItem({
        id: "work-1",
        projectId: "portal",
        githubIssueNumber: 42,
        title: "Example",
        body: "Example issue",
        acceptanceCriteria: ["It works"],
      });
      first.repository.createRun({
        id: "run-1",
        workItemId: "work-1",
        projectId: "portal",
        baseBranch: "master",
        testBranch: "test",
        baseSha: "c".repeat(40),
        skillBundleVersion: "skills-1",
        policyVersion: "policy-1",
        configHash: "f".repeat(64),
      });
      const attemptBase = {
        runId: "run-1",
        role: "build",
        provider: "stub",
        model: "stub-model",
        skillVersions: {},
        input: {},
      };
      first.repository.createAttempt({ id: "attempt-running", ordinal: 1, ...attemptBase });
      first.repository.startAttempt("run-1", "attempt-running");
      first.repository.createAttempt({ id: "attempt-queued", ordinal: 2, ...attemptBase });

      // Another Core process holds the lock: it must fail without touching the attempts.
      await expect(openCliContext(harness.runtime)).rejects.toMatchObject({ code: "factory_locked" });
      expect(first.database.prepare("SELECT id, status FROM attempts ORDER BY ordinal").all()).toEqual([
        { id: "attempt-running", status: "running" },
        { id: "attempt-queued", status: "queued" },
      ]);
      expect(first.repository.getRun("run-1").activeAttemptId).toBe("attempt-running");
    } finally {
      first.database.close();
      await first.release();
    }
    const next = await openCliContext(harness.runtime);
    try {
      expect(next.repository.getRun("run-1").activeAttemptId).toBeNull();
      expect(next.database.prepare(
        "SELECT id, status, error_code FROM attempts ORDER BY ordinal",
      ).all()).toEqual([
        { id: "attempt-running", status: "failed", error_code: "interrupted_process_exit" },
        { id: "attempt-queued", status: "failed", error_code: "interrupted_process_exit" },
      ]);
    } finally {
      next.database.close();
      await next.release();
      await workspace.cleanup();
    }
  });

  it("rejects duplicate initialization", async () => {
    const { workspace, harness } = await createCliHarness();
    try {
      await initProject(harness);
      expect(await runCli([
        "init", "--id", "portal", "--name", "Portal", "--repository", "example-org/portal", "--github-project", "1",
      ], harness.runtime)).toBe(1);
      expect(lastJson(harness.errors).error).toBe("config_already_exists");
    } finally {
      await workspace.cleanup();
    }
  });

  it("refuses a real run without arguments, without authorization and without provider profiles", async () => {
    const { workspace, harness } = await createCliHarness();
    try {
      await initProject(harness);
      expect(await runCli(["work"], harness.runtime)).toBe(1);
      expect(lastJson(harness.errors).error).toBe("work_argument_missing");

      expect(await runCli(["work", "--issue", "42", "--title", "Work", "--accept", "It works"], harness.runtime)).toBe(1);
      expect(lastJson(harness.errors).error).toBe("preflight_failed");

      expect(await runCli(["work", "--issue", "42", "--title", "Work", "--accept", "It works", "--authorize"], harness.runtime)).toBe(1);
      expect(lastJson(harness.errors).error).toBe("provider_profile_not_found");
    } finally {
      await workspace.cleanup();
    }
  });

  it("exits with 1 when factory work leaves the run failed, still printing the result", async () => {
    const { workspace, repository, harness } = await createCliHarness();
    try {
      await initProject(harness);
      await writeFile(resolve(repository, ".factory/local.json"), JSON.stringify({
        schema_version: 1,
        providers: { default_profile: "flash", profiles: { flash: { provider: "opencode", model: "stub-model" } } },
      }), "utf8");
      expect(await runCli(["run", "--issue", "42"], harness.runtime)).toBe(0);
      const context = await openCliContext(harness.runtime);
      const active = context.repository.getActiveRun("issue-42");
      expect(active).not.toBeNull();
      context.workflow.fail(active!.id, "simulated failure");
      context.database.close();
      await context.release();

      expect(await runCli(["work", "--run", active!.id], harness.runtime)).toBe(1);
      expect(lastJson(harness.output)).toMatchObject({ runId: active!.id, state: "failed", stop: "failed" });
    } finally {
      await workspace.cleanup();
    }
  });

  it("lists failed remote operations and retries one only on explicit request", async () => {
    const { workspace, harness } = await createCliHarness();
    try {
      await initProject(harness);
      const context = await openCliContext(harness.runtime);
      context.repository.createRemoteOperation({
        id: "op-1",
        operationType: "create_master_pr",
        idempotencyKey: "run-9:create-master-pr",
        requestHash: "a".repeat(64),
      });
      context.repository.startRemoteOperation("run-9:create-master-pr");
      context.repository.setRemoteOperationState({ idempotencyKey: "run-9:create-master-pr", state: "failed", error: "HTTP 405" });
      context.database.close();
      await context.release();

      expect(await runCli(["remote-ops", "list"], harness.runtime)).toBe(0);
      expect(lastJson(harness.output).operations).toEqual([
        expect.objectContaining({ idempotencyKey: "run-9:create-master-pr", state: "failed", lastError: "HTTP 405" }),
      ]);

      expect(await runCli(["remote-ops", "retry", "--key", "run-9:create-master-pr"], harness.runtime)).toBe(0);
      expect(lastJson(harness.output)).toEqual({ retried: "run-9:create-master-pr" });
      expect(await runCli(["remote-ops", "retry", "--key", "run-9:create-master-pr"], harness.runtime)).toBe(1);
      expect(lastJson(harness.errors).error).toBe("remote_operation_not_found");
    } finally {
      await workspace.cleanup();
    }
  });
});
