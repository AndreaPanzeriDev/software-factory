import { describe, expect, it } from "vitest";
import { StubGitHubProvider } from "../src/adapters/github/stub-github-provider.js";
import type { OperationContext } from "../src/adapters/github/types.js";
import { headSha } from "./helpers/database.js";

function operation(key: string, expectedHeadSha?: string): OperationContext {
  return {
    run_id: "run-1",
    idempotency_key: key,
    request_hash: "a".repeat(64),
    ...(expectedHeadSha ? { expected_head_sha: expectedHeadSha } : {}),
  };
}

function pullRequest(baseRefName: string) {
  return {
    title: "Feature",
    body: "Feature PR",
    baseRefName,
    headRefName: "factory/run-1",
    headRefOid: headSha,
    draft: true,
  };
}

describe("StubGitHubProvider", () => {
  it("creates an issue once and replays the same idempotent result", async () => {
    const provider = new StubGitHubProvider();
    const context = operation("run-1:create-issue");
    const first = await provider.createIssue({ title: "Bug", body: "Bug body", labels: ["bug"] }, context);
    const second = await provider.createIssue({ title: "Bug", body: "Bug body", labels: ["bug"] }, context);
    expect(second.number).toBe(first.number);
    expect(await provider.getProjectItems(1)).toHaveLength(1);
    expect(provider.calls.at(-1)?.outcome).toBe("idempotent_replay");
  });

  it("rejects an idempotency key reused with different content", async () => {
    const provider = new StubGitHubProvider();
    const context = operation("run-1:create-issue");
    await provider.createIssue({ title: "Bug", body: "Bug body" }, context);
    await expect(provider.createIssue({ title: "Another", body: "Different" }, { ...context, request_hash: "b".repeat(64) }))
      .rejects.toMatchObject({ code: "idempotency_conflict" });
  });

  it("merges a PR targeting test but forbids a PR targeting master", async () => {
    const provider = new StubGitHubProvider();
    const testPR = await provider.createPullRequest(pullRequest("test"), operation("run-1:create-test-pr"));
    const merged = await provider.mergeTestPullRequest(testPR.number, operation("run-1:merge-test-pr", headSha));
    expect(merged.state).toBe("MERGED");
    expect((await provider.getPullRequest(testPR.number)).mergeCommitOid).toBe(merged.mergeCommitOid);
    const masterPR = await provider.createPullRequest(pullRequest("master"), operation("run-1:create-master-pr"));
    await expect(provider.mergeTestPullRequest(masterPR.number, operation("run-1:merge-master-pr", headSha)))
      .rejects.toMatchObject({ code: "master_merge_forbidden" });
  });

  it("rejects a merge when the expected HEAD changed", async () => {
    const provider = new StubGitHubProvider();
    const pull = await provider.createPullRequest(pullRequest("test"), operation("run-1:create-test-pr"));
    await expect(provider.mergeTestPullRequest(pull.number, operation("run-1:merge-test-pr", "b".repeat(40))))
      .rejects.toMatchObject({ code: "head_mismatch" });
  });

  it("reconciles an unknown mutation without duplicating the issue", async () => {
    const provider = new StubGitHubProvider();
    const context = operation("run-1:create-issue");
    provider.failNextMutation("createIssue", "unknown");
    await expect(provider.createIssue({ title: "Bug", body: "Bug body" }, context))
      .rejects.toMatchObject({ code: "remote_response_lost", outcome: "unknown" });
    const pending = await provider.reconcileOperation(context.idempotency_key);
    expect(pending.state).toBe("unknown");
    expect(pending.result).toMatchObject({ number: 1 });
    const recovered = await provider.createIssue({ title: "Bug", body: "Bug body" }, context);
    expect(recovered.number).toBe(1);
    expect(await provider.getProjectItems(1)).toHaveLength(1);
    expect((await provider.reconcileOperation(context.idempotency_key)).state).toBe("confirmed");
  });

  it("surfaces a known remote failure without applying the mutation", async () => {
    const provider = new StubGitHubProvider();
    const context = operation("run-1:create-issue");
    provider.failNextMutation("createIssue", "known", false);
    await expect(provider.createIssue({ title: "Bug", body: "Bug body" }, context))
      .rejects.toMatchObject({ code: "remote_mutation_failed" });
    expect(await provider.getProjectItems(1)).toHaveLength(0);
  });

  it("supports comments and project status updates with mapped columns", async () => {
    const provider = new StubGitHubProvider("example-org/portal", {
      review: { name: "In review", optionId: "opt-review" },
    });
    const issue = await provider.createIssue({ title: "Bug", body: "Bug body" }, operation("run-1:create-issue"));
    const comment = await provider.addComment(issue.number, "QA passed", operation("run-1:comment"));
    expect(comment.body).toBe("QA passed");
    await provider.setProjectStatus({ issueNumber: issue.number, status: "review" }, operation("run-1:status"));
    expect(await provider.getProjectItems(1)).toEqual([{ issueNumber: issue.number, status: "In review", statusOptionId: "opt-review" }]);
  });

  it("does not expose a master merge method", () => {
    const provider = new StubGitHubProvider();
    expect(provider).not.toHaveProperty("mergeMasterPullRequest");
  });
});
