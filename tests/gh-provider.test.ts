import { describe, expect, it } from "vitest";
import { GhGitHubProvider, githubReadiness, type GhExecutor, type GhResult } from "../src/adapters/github/index.js";
import { PROJECT_STATUS } from "../src/projects/project-status.js";

const operation = {
  run_id: "run-1",
  idempotency_key: "key-1",
  request_hash: "a".repeat(64),
};

interface Reply {
  stdout?: string;
  stderr?: string;
  code?: number;
  error?: unknown;
}

class FakeGh implements GhExecutor {
  readonly calls: string[][] = [];

  constructor(private readonly handler: (args: string[]) => Reply) {}

  async run(args: string[]): Promise<GhResult> {
    this.calls.push(args);
    const reply = this.handler(args);
    return {
      stdout: reply.stdout ?? "",
      stderr: reply.stderr ?? "",
      code: reply.code ?? 0,
      ...(reply.error === undefined ? {} : { error: reply.error }),
    };
  }
}

function jsonReply(value: unknown, code = 0): Reply {
  return { stdout: JSON.stringify(value), code };
}

function queryOf(args: string[]): string {
  return args.find((arg) => arg.startsWith("query="))?.slice("query=".length) ?? "";
}

function provider(handler: (args: string[]) => Reply, testBranch = "test") {
  const gh = new FakeGh(handler);
  return {
    gh,
    github: new GhGitHubProvider({
      repository: "acme/portal",
      owner: "acme",
      projectNumber: 7,
      testBranch,
      executor: gh,
      reconcileAttempts: 2,
      reconcileDelayMs: 0,
    }),
  };
}

describe("GhGitHubProvider reads", () => {
  it("maps issues, pull requests and checks", async () => {
    const { github } = provider((args) => {
      if (args[0] === "issue") return jsonReply({ number: 12, title: "Export", body: "Body", state: "OPEN", labels: [{ name: "factory" }], url: "https://example/12" });
      if (args[0] === "pr" && args[1] === "view") {
        return jsonReply({ number: 3, title: "PR", body: "Body", baseRefName: "test", headRefName: "factory/run-1", headRefOid: "a".repeat(40), state: "MERGED", isDraft: false, url: "https://example/3", mergeCommit: { oid: "b".repeat(40) } });
      }
      if (args[0] === "pr" && args[1] === "checks") {
        return jsonReply([{ name: "unit", state: "SUCCESS" }, { name: "lint", state: "FAILURE" }, { name: "e2e", state: "IN_PROGRESS" }], 1);
      }
      return jsonReply([]);
    });
    expect(await github.getIssue(12)).toEqual({ number: 12, title: "Export", body: "Body", state: "OPEN", labels: ["factory"], url: "https://example/12" });
    const pullRequest = await github.getPullRequest(3);
    expect(pullRequest).toMatchObject({ state: "MERGED", draft: false, mergeCommitOid: "b".repeat(40), baseRefName: "test" });
    expect(await github.getPullRequestChecks(3)).toEqual([
      { id: "unit", status: "completed", conclusion: "success" },
      { id: "lint", status: "completed", conclusion: "failure" },
      { id: "e2e", status: "in_progress", conclusion: null },
    ]);
  });

  it("paginates project items", async () => {
    let page = 0;
    const { github } = provider((args) => {
      const query = queryOf(args);
      if (query.includes("... on User { projectV2(number:$number){items") && !query.includes("... on Organization { projectV2(number:$number){items")) {
        throw new Error("repositoryOwner projectV2 must use User/Organization fragments");
      }
      if (query.includes("projectV2(number:$number){items")) {
        page += 1;
        return jsonReply({
          data: {
            repositoryOwner: {
              projectV2: {
                items: page === 1
                  ? { pageInfo: { hasNextPage: true, endCursor: "cursor-1" }, nodes: [{ content: { number: 1 }, fieldValueByName: { name: "Ready", optionId: "ready-id" } }] }
                  : { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ content: { number: 2 }, fieldValueByName: { name: "Done" } }, { content: null, fieldValueByName: null }] },
              },
            },
          },
        });
      }
      return jsonReply({ data: {} });
    });
    expect(await github.getProjectItems(7)).toEqual([
      { issueNumber: 1, status: "Ready", statusOptionId: "ready-id" },
      { issueNumber: 2, status: "Done" },
    ]);
    expect(page).toBe(2);
  });
});

describe("GhGitHubProvider writes", () => {
  it("marks created issues, comments and pull requests with their operation key", async () => {
    const { gh, github } = provider((args) => {
      if (args[3]?.endsWith("/issues")) {
        return jsonReply({ number: 20, title: "Export", body: "Body", state: "open", labels: [{ name: "factory" }], html_url: "https://example/20" });
      }
      if (args[3]?.endsWith("/comments")) return jsonReply({ id: 55, body: "Note", html_url: "https://example/c/55" });
      if (args[3]?.endsWith("/pulls")) {
        return jsonReply({ number: 21, title: "PR", body: "Body", base: { ref: "test" }, head: { ref: "factory/run-1", sha: "c".repeat(40) }, state: "open", draft: true, html_url: "https://example/21" });
      }
      return jsonReply({});
    });
    const issue = await github.createIssue({ title: "Export", body: "Body", labels: ["factory"] }, operation);
    expect(issue.number).toBe(20);
    expect(gh.calls[0]!.some((arg) => arg.includes("factory-op:key-1 type=create_issue"))).toBe(true);
    expect(gh.calls[0]).toContain("labels[]=factory");

    const comment = await github.addComment(20, "Note", operation);
    expect(comment.id).toBe(55);
    expect(gh.calls[1]!.some((arg) => arg.includes("factory-op:key-1 type=add_comment"))).toBe(true);

    const pullRequest = await github.createPullRequest(
      { title: "PR", body: "Body", baseRefName: "test", headRefName: "factory/run-1", headRefOid: "c".repeat(40) },
      operation,
    );
    expect(pullRequest).toMatchObject({ number: 21, state: "OPEN", draft: true, baseRefName: "test", headRefOid: "c".repeat(40) });
    expect(gh.calls[2]).toContain("base=test");
    expect(gh.calls[2]).toContain("draft=true");
  });

  it("merges only a test-branch pull request at the expected HEAD", async () => {
    const head = "d".repeat(40);
    const { gh, github } = provider((args) => {
      if (args[0] === "pr" && args[1] === "view") {
        const baseRefName = args.includes("42") ? "master" : "test";
        const state = args.includes("43") ? "MERGED" : "OPEN";
        return jsonReply({ number: 1, title: "PR", body: "", baseRefName, headRefName: "factory/run-1", headRefOid: head, state, isDraft: false, url: "u", mergeCommit: state === "MERGED" ? { oid: "e".repeat(40) } : null });
      }
      if (args[3]?.endsWith("/merge")) return jsonReply({ merged: true, sha: "f".repeat(40) });
      return jsonReply({});
    });
    await expect(github.mergeTestPullRequest(42, operation)).rejects.toMatchObject({ code: "master_merge_forbidden" });
    await expect(github.mergeTestPullRequest(1, { ...operation, expected_head_sha: "b".repeat(40) })).rejects.toMatchObject({ code: "head_mismatch" });
    expect(await github.mergeTestPullRequest(1, { ...operation, expected_head_sha: head })).toEqual({ number: 1, state: "MERGED", mergeCommitOid: "f".repeat(40) });
    expect(await github.mergeTestPullRequest(43, operation)).toEqual({ number: 43, state: "MERGED", mergeCommitOid: "e".repeat(40) });
    expect(gh.calls.filter((args) => args[3]?.endsWith("/merge"))).toHaveLength(1);
  });

  it("reconciles an operation by its marker", async () => {
    const { github } = provider((args) => {
      if (args.includes("search/issues")) return jsonReply({ items: args.includes("missing") ? [] : [{ number: 31, pull_request: {} }] });
      return jsonReply({});
    });
    expect(await github.reconcileOperation("key-1")).toMatchObject({ state: "confirmed", result: { number: 31, kind: "pull_request" } });
  });

  it("confirms a marker the search index has not seen yet, and stays unknown otherwise", async () => {
    let scans = 0;
    const lagging = provider((args) => {
      if (args.includes("search/issues")) return jsonReply({ items: [] });
      if (args.some((arg) => arg.startsWith("repos/acme/portal/issues"))) {
        scans += 1;
        return jsonReply(scans === 1
          ? [{ number: 40, body: "unrelated" }]
          : [
            { number: 40, body: "unrelated" },
            { number: 41, body: "Body\n\n<!-- factory-op:key-2 type=create_issue -->" },
          ]);
      }
      return jsonReply({});
    });
    expect(await lagging.github.reconcileOperation("key-2")).toMatchObject({ state: "confirmed", result: { number: 41, kind: "issue" } });
    expect(scans).toBe(2);

    const absent = provider((args) => {
      if (args.includes("search/issues")) return jsonReply({ items: [] });
      if (args.some((arg) => arg.startsWith("repos/acme/portal/issues"))) return jsonReply([{ number: 40, body: "unrelated" }]);
      return jsonReply({});
    });
    expect(await absent.github.reconcileOperation("missing")).toMatchObject({ state: "unknown" });
  });

  it("reuses the existing project item, sets the status and caches the Status field lookup", async () => {
    let itemExists = false;
    let itemOption: string | null = null;
    const statusByOption = new Map([["O1", "Backlog"], ["O2", "Ready"], ["O3", "Pull Request"]]);
    const { gh, github } = provider((args) => {
      const query = queryOf(args);
      if (query.startsWith("query($owner:String!,$number:Int!){repositoryOwner")) {
        expect(query).toContain("... on User { projectV2");
        expect(query).toContain("... on Organization { projectV2");
        return jsonReply({
          data: {
            repositoryOwner: {
              projectV2: {
                id: "P1",
                fields: {
                  nodes: [{
                    id: "F1",
                    name: "Status",
                    options: [
                      { id: "O1", name: "Backlog" },
                      { id: "O2", name: "Ready" },
                      { id: "O3", name: "Pull Request" },
                    ],
                  }],
                },
              },
            },
          },
        });
      }
      if (query.includes("node(id:$content)")) {
        return jsonReply({
          data: {
            node: {
              projectItems: {
                nodes: itemExists && itemOption
                  ? [{ id: "I1", project: { id: "P1" }, fieldValueByName: { name: statusByOption.get(itemOption), optionId: itemOption } }]
                  : [],
              },
            },
          },
        });
      }
      if (query.includes("addProjectV2ItemById")) {
        itemExists = true;
        return jsonReply({ data: { addProjectV2ItemById: { item: { id: "I1" } } } });
      }
      if (query.includes("updateProjectV2ItemFieldValue")) {
        itemExists = true;
        itemOption = args.find((arg) => arg.startsWith("option="))?.slice("option=".length) ?? null;
        return jsonReply({ data: { projectV2Item: { id: "I1" } } });
      }
      if (args[0] === "api" && args[1]?.startsWith("repos/")) return jsonReply({ node_id: "N1" });
      return jsonReply({});
    });
    await github.setProjectStatus({ issueNumber: 9, status: PROJECT_STATUS.backlog }, operation);
    const update = gh.calls.find((args) => queryOf(args).includes("updateProjectV2ItemFieldValue"))!;
    expect(update).toContain("option=O1");
    expect(update).toContain("field=F1");
    expect(gh.calls.filter((args) => queryOf(args).includes("addProjectV2ItemById"))).toHaveLength(1);

    await github.setProjectStatus({ issueNumber: 9, status: PROJECT_STATUS.ready }, operation);
    expect(gh.calls.filter((args) => queryOf(args).includes("addProjectV2ItemById"))).toHaveLength(1);
    expect(gh.calls.filter((args) => queryOf(args).includes("updateProjectV2ItemFieldValue"))).toHaveLength(2);
    expect(gh.calls.at(-1)).toContain("option=O2");

    // Legacy Pull Request column still satisfies the review stage when no explicit mapping exists.
    await github.setProjectStatus({ issueNumber: 9, status: PROJECT_STATUS.review }, operation);
    expect(gh.calls.at(-1)).toContain("option=O3");

    // Re-setting the current status is a no-op.
    await github.setProjectStatus({ issueNumber: 9, status: PROJECT_STATUS.review }, operation);
    expect(gh.calls.filter((args) => queryOf(args).includes("updateProjectV2ItemFieldValue"))).toHaveLength(3);
    expect(gh.calls.filter((args) => queryOf(args).includes("fields(first:50)"))).toHaveLength(1);
    await expect(github.setProjectStatus({ issueNumber: 9, status: PROJECT_STATUS.done }, operation))
      .rejects.toMatchObject({ code: "project_status_column_missing", details: { stage: "done" } });
  });

  it("uses configured Status column option IDs regardless of their names", async () => {
    const gh = new FakeGh((args) => {
      const query = queryOf(args);
      if (query.startsWith("query($owner:String!,$number:Int!){repositoryOwner")) {
        return jsonReply({
          data: {
            repositoryOwner: {
              projectV2: {
                id: "P1",
                fields: {
                  nodes: [{
                    id: "F1",
                    name: "Status",
                    options: [
                      { id: "opt-backlog", name: "Ideas" },
                      { id: "opt-ready", name: "Queue" },
                      { id: "opt-progress", name: "Doing" },
                      { id: "opt-review", name: "In review" },
                      { id: "opt-done", name: "Shipped" },
                    ],
                  }],
                },
              },
            },
          },
        });
      }
      if (query.includes("node(id:$content)")) return jsonReply({ data: { node: { projectItems: { nodes: [] } } } });
      if (query.includes("addProjectV2ItemById")) return jsonReply({ data: { addProjectV2ItemById: { item: { id: "I1" } } } });
      if (query.includes("updateProjectV2ItemFieldValue")) return jsonReply({ data: { projectV2Item: { id: "I1" } } });
      if (args[0] === "api" && args[1]?.startsWith("repos/")) return jsonReply({ node_id: "N1" });
      return jsonReply({});
    });
    const github = new GhGitHubProvider({
      repository: "acme/portal",
      owner: "acme",
      projectNumber: 7,
      testBranch: "test",
      executor: gh,
      statusColumns: {
        backlog: "opt-backlog",
        ready: "opt-ready",
        in_progress: "opt-progress",
        review: "opt-review",
        done: "opt-done",
      },
    });
    await github.setProjectStatus({ issueNumber: 9, status: PROJECT_STATUS.inProgress }, operation);
    expect(gh.calls.find((args) => queryOf(args).includes("updateProjectV2ItemFieldValue"))).toContain("option=opt-progress");

    const broken = new GhGitHubProvider({
      repository: "acme/portal",
      owner: "acme",
      projectNumber: 7,
      testBranch: "test",
      executor: new FakeGh((args) => {
        if (queryOf(args).startsWith("query($owner:String!,$number:Int!){repositoryOwner")) {
          return jsonReply({
            data: {
              repositoryOwner: {
                projectV2: { id: "P1", fields: { nodes: [{ id: "F1", name: "Status", options: [{ id: "opt-backlog", name: "Ideas" }] }] } },
              },
            },
          });
        }
        return jsonReply({});
      }),
      statusColumns: { backlog: "opt-backlog", ready: "missing-id", in_progress: "opt-progress", review: "opt-review", done: "opt-done" },
    });
    await expect(broken.setProjectStatus({ issueNumber: 9, status: PROJECT_STATUS.ready }, operation))
      .rejects.toMatchObject({ code: "project_status_column_missing", details: { stage: "ready", optionId: "missing-id" } });
  });

  it("keeps digit-only status option IDs as strings in GraphQL variables", async () => {
    const { gh, github } = provider((args) => {
      const query = queryOf(args);
      if (query.startsWith("query($owner:String!,$number:Int!){repositoryOwner")) {
        return jsonReply({
          data: {
            repositoryOwner: {
              projectV2: {
                id: "P1",
                fields: { nodes: [{ id: "F1", name: "Status", options: [{ id: "98236657", name: "Done" }] }] },
              },
            },
          },
        });
      }
      if (query.includes("node(id:$content)")) {
        return jsonReply({
          data: {
            node: {
              projectItems: {
                nodes: [{ id: "I1", project: { id: "P1" }, fieldValueByName: { name: "Pull Request" } }],
              },
            },
          },
        });
      }
      if (query.includes("updateProjectV2ItemFieldValue")) return jsonReply({ data: { projectV2Item: { id: "I1" } } });
      if (args[0] === "api" && args[1]?.startsWith("repos/")) return jsonReply({ node_id: "N1" });
      return jsonReply({});
    });

    await github.setProjectStatus({ issueNumber: 9, status: PROJECT_STATUS.done }, operation);

    const lookup = gh.calls.find((args) => queryOf(args).includes("repositoryOwner"))!;
    expect(lookup[lookup.indexOf("number=7") - 1]).toBe("-F");
    expect(lookup[lookup.indexOf("owner=acme") - 1]).toBe("-f");
    const update = gh.calls.find((args) => queryOf(args).includes("updateProjectV2ItemFieldValue"))!;
    const optionIndex = update.indexOf("option=98236657");
    expect(optionIndex).toBeGreaterThan(-1);
    expect(update[optionIndex - 1]).toBe("-f");
  });
});

describe("GhGitHubProvider failures", () => {
  it("distinguishes a missing CLI, an unknown outcome and a command failure", async () => {
    const missing = provider(() => ({ error: { code: "ENOENT", message: "spawn gh ENOENT" }, stderr: "not found" })).github;
    await expect(missing.getIssue(1)).rejects.toMatchObject({ code: "gh_not_installed" });

    const unknown = provider(() => ({ error: { killed: true, signal: "SIGTERM", message: "timed out" } })).github;
    await expect(unknown.getIssue(1)).rejects.toMatchObject({ code: "gh_response_unknown", outcome: "unknown" });

    const failed = provider(() => ({ code: 1, stderr: "not found" })).github;
    await expect(failed.getIssue(1)).rejects.toMatchObject({ code: "gh_command_failed" });
  });

  it("reports GitHub readiness", async () => {
    const missing = await githubReadiness(new FakeGh(() => ({ error: { code: "ENOENT", message: "missing" }, stderr: "missing" })));
    expect(missing.status).toBe("unavailable");

    const unauthenticated = await githubReadiness(new FakeGh((args) => (args[0] === "auth" ? { code: 1, stderr: "not logged in" } : { stdout: "gh 2.0" })));
    expect(unauthenticated).toMatchObject({ status: "unavailable", checks: [{ id: "gh_installed", status: "passed" }, { id: "gh_authenticated", status: "failed" }] });

    const ready = await githubReadiness(new FakeGh((args) => {
      if (args[0] === "--version") return { stdout: "gh 2.0" };
      if (args[0] === "auth") return { stdout: "Logged in" };
      return { stdout: "octocat\n" };
    }));
    expect(ready.status).toBe("healthy");
  });
});
