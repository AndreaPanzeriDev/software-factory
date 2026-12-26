import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { GitRepository } from "../src/git/git-repository.js";
import { WorkRepository } from "../src/persistence/work.js";
import { ReviewService } from "../src/review/index.js";
import { createDatabaseHarness, type DatabaseHarness } from "./helpers/database.js";
import { RoleProvider, attempt } from "./helpers/providers.js";
import { createTestRepository, createTestWorkspace, type TestWorkspace } from "./helpers/workspace.js";

const project = {
  id: "project-1",
  name: "Portal",
  repository: { owner: "example-org", name: "portal", remote: "https://github.com/example-org/portal" },
};

const CRITERION = "The orders page offers a CSV download";

async function createReviewHarness() {
  const database = await createDatabaseHarness();
  const gitWorkspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(gitWorkspace);
  const git = new GitRepository({ repositoryPath });
  const work = new WorkRepository(database.database);
  const item = work.createDraftWorkItem({
    id: "review-item",
    projectId: "project-1",
    title: "Add CSV export",
    body: "Users need CSV export",
    acceptanceCriteria: [CRITERION],
    kind: "feature",
  });
  work.attachIssue({ id: item.id, issueNumber: 4343 });
  const worktree = await git.createWorktree({
    worktreePath: git.worktreePathFor("run-review"),
    branch: "factory/run-review",
    baseBranch: "master",
  });
  const run = database.repository.createRun({
    id: "run-review",
    workItemId: item.id,
    projectId: "project-1",
    baseBranch: "master",
    testBranch: "test",
    baseSha: worktree.baseSha,
    skillBundleVersion: "bundle-1",
    policyVersion: "policy-1",
    configHash: "f".repeat(64),
  });
  database.workflow.dispatch("PREFLIGHT_PASSED", run.id);
  database.workflow.dispatch("BUILD_COMPLETED", run.id, { headSha: worktree.baseSha });
  database.workflow.dispatch("QA_PASSED", run.id, { headSha: worktree.baseSha });
  const review = new ReviewService(database.repository, work, database.workflow, git);
  return { database, gitWorkspace, git, review, runId: run.id, headSha: worktree.baseSha };
}

async function cleanup(harness: { database: DatabaseHarness; gitWorkspace: TestWorkspace }) {
  await harness.database.cleanup();
  await harness.gitWorkspace.cleanup();
}

const approved = {
  hypotheses: [{ statement: "Export only returns the tenant's orders", verdict: "confirmed", evidence: ["export.ts:12"] }],
  prior_findings: [],
  findings: [],
  verification: [{ command: "pnpm test", result: "passed", evidence: "48 passed" }],
  conclusion: "approved",
};

describe("ReviewService", () => {
  it("approves an independently verified change and advances to preview", async () => {
    const harness = await createReviewHarness();
    try {
      const provider = new RoleProvider({ review: (task) => attempt(task, { result: approved }) });
      const outcome = await harness.review.executeReview({ runId: harness.runId, provider, project });
      expect(outcome.status).toBe("approved");
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("preview");
      expect(provider.prompts[0]).toContain("factory-review");
      expect(provider.prompts[0]).toContain("mattpocock:code-review");
    } finally {
      await cleanup(harness);
    }
  });

  it("checks prior findings before anything else and records their outcome", async () => {
    const harness = await createReviewHarness();
    try {
      harness.database.repository.recordFinding({
        id: "run-review-F1-1",
        runId: harness.runId,
        reviewRound: 1,
        owner: "qa",
        class: "Verification miss",
        severity: "should_fix",
        location: "test coverage",
        description: "cosmetic copy gap",
        evidence: [],
        introducedHeadSha: harness.headSha,
      });
      const provider = new RoleProvider({
        review: (task) => attempt(task, { result: { ...approved, prior_findings: [{ id: "run-review-F1-1", status: "fixed", evidence: ["tests/export.test.ts:8"] }] } }),
      });
      const outcome = await harness.review.executeReview({ runId: harness.runId, provider, project });
      expect(outcome.status).toBe("approved");
      expect(harness.database.repository.listFindings(harness.runId)[0]).toMatchObject({ id: "run-review-F1-1", status: "fixed" });
    } finally {
      await cleanup(harness);
    }
  });

  it("returns to build when a blocking prior finding is not fixed", async () => {
    const harness = await createReviewHarness();
    try {
      harness.database.repository.recordFinding({
        id: "run-review-F1-1",
        runId: harness.runId,
        reviewRound: 1,
        owner: "build",
        class: "Bug",
        severity: "blocker",
        location: "export.ts:12",
        description: "missing tenant scope",
        evidence: [],
        introducedHeadSha: harness.headSha,
      });
      const provider = new RoleProvider({
        review: (task) => attempt(task, { result: { ...approved, conclusion: "changes_requested", prior_findings: [{ id: "run-review-F1-1", status: "not_fixed", evidence: ["export.ts:14"] }] } }),
      });
      const outcome = await harness.review.executeReview({ runId: harness.runId, provider, project });
      expect(outcome).toMatchObject({ status: "changes_requested", target: "building" });
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("building");
      expect(harness.database.repository.listFindings(harness.runId)[0]).toMatchObject({ status: "not_fixed" });
    } finally {
      await cleanup(harness);
    }
  });

  it("routes should_fix findings back to their owner when the reviewer requests changes", async () => {
    const build = await createReviewHarness();
    try {
      const provider = new RoleProvider({
        review: (task) => attempt(task, {
          result: {
            ...approved,
            conclusion: "changes_requested",
            findings: [{
              class: "Gap",
              severity: "should_fix",
              owner: "build",
              location: "style.css:106",
              description: "bottom safe-area inset is not reserved",
              evidence: ["style.css:106"],
            }],
          },
        }),
      });
      const outcome = await build.review.executeReview({ runId: build.runId, provider, project });
      expect(outcome).toMatchObject({ status: "changes_requested", target: "building" });
      expect(outcome.reasons.join(" ")).toContain("reviewer requested changes");
      expect(build.database.workflow.getRun(build.runId).state).toBe("building");
      expect(build.database.repository.listFindings(build.runId)).toHaveLength(1);
    } finally {
      await cleanup(build);
    }

    const qa = await createReviewHarness();
    try {
      qa.database.repository.recordFinding({
        id: "run-review-F1-1",
        runId: qa.runId,
        reviewRound: 1,
        owner: "qa",
        class: "Verification miss",
        severity: "should_fix",
        location: "tests",
        description: "missing assertion",
        evidence: [],
        introducedHeadSha: qa.headSha,
      });
      const provider = new RoleProvider({
        review: (task) => attempt(task, {
          result: {
            ...approved,
            conclusion: "changes_requested",
            prior_findings: [{ id: "run-review-F1-1", status: "not_fixed", evidence: ["tests:1"] }],
          },
        }),
      });
      const outcome = await qa.review.executeReview({ runId: qa.runId, provider, project });
      expect(outcome).toMatchObject({ status: "changes_requested", target: "qa" });
      expect(qa.database.workflow.getRun(qa.runId).state).toBe("qa");
      expect(qa.database.repository.listFindings(qa.runId)[0]).toMatchObject({ status: "not_fixed" });
    } finally {
      await cleanup(qa);
    }
  });

  it("keeps should_fix observations non-blocking when the reviewer approves", async () => {
    const harness = await createReviewHarness();
    try {
      const provider = new RoleProvider({
        review: (task) => attempt(task, {
          result: {
            ...approved,
            conclusion: "approved",
            findings: [{
              class: "Gap",
              severity: "should_fix",
              owner: "build",
              location: "style.css:106",
              description: "cosmetic follow-up",
              evidence: [],
            }],
          },
        }),
      });
      const outcome = await harness.review.executeReview({ runId: harness.runId, provider, project });
      expect(outcome.status).toBe("approved");
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("preview");
    } finally {
      await cleanup(harness);
    }
  });

  it("does not bounce for over-engineering changes_requested and explains the review reason", async () => {
    const harness = await createReviewHarness();
    try {
      const provider = new RoleProvider({
        review: (task) => attempt(task, {
          result: {
            ...approved,
            conclusion: "changes_requested",
            findings: [{
              class: "Over-engineering",
              severity: "should_fix",
              owner: "build",
              location: "export.ts",
              description: "unused helper",
              evidence: [],
            }],
          },
        }),
      });
      const outcome = await harness.review.executeReview({ runId: harness.runId, provider, project });
      expect(outcome.status).toBe("unverified");
      expect(outcome.reasons.join(" ")).toContain("reviewer conclusion: changes_requested");
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("review");
    } finally {
      await cleanup(harness);
    }
  });

  it("does not approve when a prior finding was not assessed", async () => {
    const harness = await createReviewHarness();
    try {
      harness.database.repository.recordFinding({
        id: "run-review-F1-1",
        runId: harness.runId,
        reviewRound: 1,
        owner: "qa",
        class: "Verification miss",
        severity: "should_fix",
        location: "test coverage",
        description: "gap",
        evidence: [],
        introducedHeadSha: harness.headSha,
      });
      const provider = new RoleProvider({ review: (task) => attempt(task, { result: approved }) });
      const outcome = await harness.review.executeReview({ runId: harness.runId, provider, project });
      expect(outcome.status).toBe("unverified");
      expect(outcome.reasons.join(" ")).toContain("prior finding not assessed");
      expect(harness.database.workflow.getRun(harness.runId).state).toBe("review");
    } finally {
      await cleanup(harness);
    }
  });

  it("rejects an assessment of an unknown prior finding", async () => {
    const harness = await createReviewHarness();
    try {
      const provider = new RoleProvider({
        review: (task) => attempt(task, { result: { ...approved, prior_findings: [{ id: "made-up", status: "fixed", evidence: ["x:1"] }] } }),
      });
      await expect(harness.review.executeReview({ runId: harness.runId, provider, project }))
        .rejects.toMatchObject({ code: "review_unknown_prior_finding" });
    } finally {
      await cleanup(harness);
    }
  });

  it("routes blocking findings to their owner and never blocks on over-engineering", async () => {
    const build = await createReviewHarness();
    try {
      const provider = new RoleProvider({
        review: (task) => attempt(task, {
          result: {
            ...approved,
            conclusion: "changes_requested",
            findings: [{ class: "Bug", severity: "blocker", owner: "build", location: "export.ts:9", description: "wrong tenant scope", evidence: ["export.ts:9"] }],
          },
        }),
      });
      const outcome = await build.review.executeReview({ runId: build.runId, provider, project });
      expect(outcome).toMatchObject({ status: "changes_requested", target: "building" });
      expect(build.database.workflow.getRun(build.runId).state).toBe("building");
      expect(build.database.repository.listFindings(build.runId)).toHaveLength(1);
    } finally {
      await cleanup(build);
    }

    const qa = await createReviewHarness();
    try {
      const provider = new RoleProvider({
        review: (task) => attempt(task, {
          result: {
            ...approved,
            conclusion: "changes_requested",
            findings: [{ class: "Verification miss", severity: "blocker", owner: "qa", location: "tests", description: "missing assertion", evidence: [] }],
          },
        }),
      });
      const outcome = await qa.review.executeReview({ runId: qa.runId, provider, project });
      expect(outcome).toMatchObject({ status: "changes_requested", target: "qa" });
      expect(qa.database.workflow.getRun(qa.runId).state).toBe("qa");
    } finally {
      await cleanup(qa);
    }

    const lean = await createReviewHarness();
    try {
      const provider = new RoleProvider({
        review: (task) => attempt(task, {
          result: {
            ...approved,
            findings: [{ class: "Over-engineering", severity: "blocker", owner: "build", location: "export.ts", description: "unused abstraction", evidence: [] }],
          },
        }),
      });
      const outcome = await lean.review.executeReview({ runId: lean.runId, provider, project });
      expect(outcome.status).toBe("approved");
      expect(lean.database.repository.listFindings(lean.runId)).toHaveLength(1);
    } finally {
      await cleanup(lean);
    }
  });

  it("stops for a human decision and for an unverified conclusion", async () => {
    const human = await createReviewHarness();
    try {
      const provider = new RoleProvider({
        review: (task) => attempt(task, {
          result: {
            ...approved,
            conclusion: "unverified",
            findings: [{ class: "Scope drift", severity: "blocker", owner: "human", location: "export.ts", description: "product decision", evidence: [] }],
          },
        }),
      });
      const outcome = await human.review.executeReview({ runId: human.runId, provider, project });
      expect(outcome.status).toBe("unverified");
      expect(outcome.reasons.join(" ")).toContain("human decision required");
      expect(human.database.workflow.getRun(human.runId).state).toBe("review");
    } finally {
      await cleanup(human);
    }

    const unsure = await createReviewHarness();
    try {
      const provider = new RoleProvider({ review: (task) => attempt(task, { result: { ...approved, conclusion: "unverified" } }) });
      expect((await unsure.review.executeReview({ runId: unsure.runId, provider, project })).status).toBe("unverified");
      expect(unsure.database.workflow.getRun(unsure.runId).state).toBe("review");
    } finally {
      await cleanup(unsure);
    }
  });

  it("rejects a change when the reviewer rerun or the Core rerun fails", async () => {
    const reviewer = await createReviewHarness();
    try {
      const provider = new RoleProvider({
        review: (task) => attempt(task, { result: { ...approved, conclusion: "changes_requested", verification: [{ command: "pnpm test", result: "failed", evidence: "2 failed" }] } }),
      });
      const outcome = await reviewer.review.executeReview({ runId: reviewer.runId, provider, project });
      expect(outcome).toMatchObject({ status: "changes_requested", target: "qa" });
      expect(reviewer.database.workflow.getRun(reviewer.runId).state).toBe("qa");
    } finally {
      await cleanup(reviewer);
    }

    const core = await createReviewHarness();
    try {
      const provider = new RoleProvider({ review: (task) => attempt(task, { result: approved }) });
      const outcome = await core.review.executeReview({
        runId: core.runId,
        provider,
        project,
        rerun: [{ id: "tests", command: "exit 1", timeout_seconds: 10 }],
      });
      expect(outcome).toMatchObject({ status: "changes_requested", target: "qa" });
      expect(outcome.rerun?.passed).toBe(false);
      expect(core.database.workflow.getRun(core.runId).state).toBe("qa");
    } finally {
      await cleanup(core);
    }

    const green = await createReviewHarness();
    try {
      const provider = new RoleProvider({ review: (task) => attempt(task, { result: approved }) });
      const outcome = await green.review.executeReview({
        runId: green.runId,
        provider,
        project,
        rerun: [{ id: "tests", command: "exit 0", timeout_seconds: 10 }],
      });
      expect(outcome.rerun?.passed).toBe(true);
      expect(green.database.workflow.getRun(green.runId).state).toBe("preview");
    } finally {
      await cleanup(green);
    }
  });

  it("does not approve without verification and rejects a modified worktree", async () => {
    const none = await createReviewHarness();
    try {
      const provider = new RoleProvider({ review: (task) => attempt(task, { result: { ...approved, verification: [] } }) });
      const outcome = await none.review.executeReview({ runId: none.runId, provider, project });
      expect(outcome.status).toBe("unverified");
      expect(outcome.reasons).toContain("no verification was rerun");
    } finally {
      await cleanup(none);
    }

    const modified = await createReviewHarness();
    try {
      const provider = new RoleProvider({
        review: async (task) => {
          await writeFile(resolve(task.workspace_path, "patch.txt"), "x\n");
          return attempt(task, { result: approved });
        },
      });
      await expect(modified.review.executeReview({ runId: modified.runId, provider, project }))
        .rejects.toMatchObject({ code: "review_modified_branch" });
      expect(modified.database.workflow.getRun(modified.runId).state).toBe("review");
    } finally {
      await cleanup(modified);
    }
  });

  it("refuses to review outside the review state", async () => {
    const harness = await createReviewHarness();
    try {
      harness.database.workflow.bounceToBuild(harness.runId, { headSha: harness.headSha, reason: "test" });
      const provider = new RoleProvider({ review: (task) => attempt(task, { result: approved }) });
      await expect(harness.review.executeReview({ runId: harness.runId, provider, project }))
        .rejects.toMatchObject({ code: "invalid_review_state" });
    } finally {
      await cleanup(harness);
    }
  });
});
