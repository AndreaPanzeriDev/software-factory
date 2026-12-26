import { describe, expect, it } from "vitest";
import { AgentRunner } from "../src/agents/runner.js";
import { StubProvider } from "../src/agents/stub-provider.js";
import { createDatabaseHarness, headSha } from "./helpers/database.js";
import { taskFor } from "./helpers/agents.js";

describe("AgentRunner", () => {
  it("validates and persists a successful result without advancing the run", async () => {
    const harness = await createDatabaseHarness();
    try {
      const runner = new AgentRunner(harness.repository);
      const result = await runner.execute({
        provider: new StubProvider({ scenarios: { build: { headSha } } }),
        task: taskFor("build"),
        skillVersions: { build: "1.0.0" },
      });
      expect(result.status).toBe("completed");
      expect(harness.workflow.getRun("run-1").state).toBe("preflight");
      expect(harness.workflow.getRun("run-1").activeAttemptId).toBeNull();
      expect(harness.database.prepare("SELECT status, role, ordinal FROM attempts").get())
        .toMatchObject({ status: "succeeded", role: "build", ordinal: 1 });
    } finally {
      await harness.cleanup();
    }
  });

  it("discards the queued attempt when start is refused by an active attempt", async () => {
    const harness = await createDatabaseHarness();
    try {
      harness.repository.createAttempt({
        id: "attempt-active",
        runId: "run-1",
        role: "build",
        ordinal: 1,
        provider: "stub",
        model: "stub-model",
        skillVersions: {},
        input: {},
      });
      harness.repository.startAttempt("run-1", "attempt-active");
      const runner = new AgentRunner(harness.repository);
      await expect(runner.execute({
        provider: new StubProvider({ scenarios: { build: { headSha } } }),
        task: taskFor("build"),
        skillVersions: {},
      })).rejects.toMatchObject({ code: "attempt_already_active" });
      expect(harness.database.prepare("SELECT id, status FROM attempts ORDER BY ordinal").all()).toEqual([
        { id: "attempt-active", status: "running" },
      ]);
      expect(harness.repository.getRun("run-1").activeAttemptId).toBe("attempt-active");
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects malformed output and records the failed attempt", async () => {
    const harness = await createDatabaseHarness();
    try {
      const runner = new AgentRunner(harness.repository);
      await expect(runner.execute({
        provider: new StubProvider({ scenarios: { build: { malformed: true } } }),
        task: taskFor("build"),
        skillVersions: {},
      })).rejects.toMatchObject({ code: "contract_validation_failed" });
      expect(harness.database.prepare("SELECT status, error_code FROM attempts").get())
        .toMatchObject({ status: "failed", error_code: "contract_validation_failed" });
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects a result with a different attempt ID", async () => {
    const harness = await createDatabaseHarness();
    try {
      const runner = new AgentRunner(harness.repository);
      await expect(runner.execute({
        provider: new StubProvider({ scenarios: { build: { attemptId: "another-attempt" } } }),
        task: taskFor("build"),
        skillVersions: {},
      })).rejects.toMatchObject({ code: "attempt_id_mismatch" });
    } finally {
      await harness.cleanup();
    }
  });

  it("rejects a non-build result with a different HEAD", async () => {
    const harness = await createDatabaseHarness();
    try {
      harness.workflow.dispatch("PREFLIGHT_PASSED", "run-1");
      harness.workflow.dispatch("BUILD_COMPLETED", "run-1", { headSha });
      const runner = new AgentRunner(harness.repository);
      await expect(runner.execute({
        provider: new StubProvider({ scenarios: { qa: { headSha: "b".repeat(40) } } }),
        task: taskFor("qa"),
        skillVersions: {},
      })).rejects.toMatchObject({ code: "head_mismatch" });
    } finally {
      await harness.cleanup();
    }
  });

  it("checks required capabilities before creating an attempt", async () => {
    const harness = await createDatabaseHarness();
    try {
      const runner = new AgentRunner(harness.repository);
      await expect(runner.execute({
        provider: new StubProvider({ capabilities: { repositoryEditing: false } }),
        task: taskFor("build"),
        skillVersions: {},
      })).rejects.toMatchObject({ code: "provider_capability_missing" });
      expect(harness.database.prepare("SELECT COUNT(*) AS count FROM attempts").get()).toMatchObject({ count: 0 });
    } finally {
      await harness.cleanup();
    }
  });

  it("requires browser capability for user documentation", async () => {
    const harness = await createDatabaseHarness();
    try {
      const runner = new AgentRunner(harness.repository);
      await expect(runner.execute({
        provider: new StubProvider({ capabilities: { browser: false } }),
        task: taskFor("docs_user"),
        skillVersions: {},
      })).rejects.toMatchObject({ code: "provider_capability_missing" });
    } finally {
      await harness.cleanup();
    }
  });

  it("times out, cancels the provider and preserves the timed-out attempt", async () => {
    const harness = await createDatabaseHarness();
    try {
      const provider = new StubProvider({ scenarios: { build: { delayMs: 1100 } } });
      const runner = new AgentRunner(harness.repository);
      await expect(runner.execute({
        provider,
        task: taskFor("build", { budget: { max_seconds: 1 } }),
        skillVersions: {},
      })).rejects.toMatchObject({ code: "provider_aborted" });
      expect(provider.cancelledAttempts.has("attempt-build-1")).toBe(true);
      expect(harness.database.prepare("SELECT status FROM attempts").get()).toMatchObject({ status: "timed_out" });
    } finally {
      await harness.cleanup();
    }
  }, 5000);

  it("cancels an execution through an external abort signal", async () => {
    const harness = await createDatabaseHarness();
    try {
      const provider = new StubProvider({ scenarios: { build: { delayMs: 1100 } } });
      const runner = new AgentRunner(harness.repository);
      const controller = new AbortController();
      const execution = runner.execute({
        provider,
        task: taskFor("build"),
        skillVersions: {},
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 10);
      await expect(execution).rejects.toMatchObject({ code: "provider_aborted" });
      expect(provider.cancelledAttempts.has("attempt-build-1")).toBe(true);
      expect(harness.database.prepare("SELECT status FROM attempts").get()).toMatchObject({ status: "cancelled" });
    } finally {
      await harness.cleanup();
    }
  }, 5000);

  it("returns partial output without advancing the run", async () => {
    const harness = await createDatabaseHarness();
    try {
      const runner = new AgentRunner(harness.repository);
      const result = await runner.execute({
        provider: new StubProvider({ scenarios: { build: { status: "partial" } } }),
        task: taskFor("build"),
        skillVersions: {},
      });
      expect(result.status).toBe("partial");
      expect(result.remaining_work).toHaveLength(1);
      expect(harness.workflow.getRun("run-1").state).toBe("preflight");
    } finally {
      await harness.cleanup();
    }
  });

  it("assigns a new ordinal on retry", async () => {
    const harness = await createDatabaseHarness();
    try {
      const runner = new AgentRunner(harness.repository);
      await expect(runner.execute({
        provider: new StubProvider({ scenarios: { build: { malformed: true } } }),
        task: taskFor("build"),
        skillVersions: {},
      })).rejects.toBeDefined();
      await runner.execute({
        provider: new StubProvider({ scenarios: { build: { headSha } } }),
        task: taskFor("build", { attempt_id: "attempt-build-2" }),
        skillVersions: {},
      });
      const rows = harness.database.prepare("SELECT ordinal FROM attempts ORDER BY ordinal").all() as Array<{ ordinal: number }>;
      expect(rows.map((row) => row.ordinal)).toEqual([1, 2]);
    } finally {
      await harness.cleanup();
    }
  });

  it("redacts secrets from agent events", async () => {
    const harness = await createDatabaseHarness();
    try {
      const runner = new AgentRunner(harness.repository);
      await runner.execute({
        provider: new StubProvider({ scenarios: { build: { logMessage: "token=fake-secret-token", headSha } } }),
        task: taskFor("build"),
        skillVersions: {},
      });
      const events = harness.repository.listEvents("run-1");
      expect(JSON.stringify(events)).not.toContain("fake-secret-token");
      expect(JSON.stringify(events)).toContain("[REDACTED]");
    } finally {
      await harness.cleanup();
    }
  });

  it("does not expose a GitHub writer on the stub provider", () => {
    const provider = new StubProvider();
    expect(provider.manifest().capabilities.github_write).toBe(false);
    expect(provider).not.toHaveProperty("createIssue");
    expect(provider).not.toHaveProperty("mergePullRequest");
  });
});
