import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { StubGitHubProvider } from "../src/adapters/github/index.js";
import type { MergeResult, OperationContext } from "../src/adapters/github/types.js";
import { approveLocal } from "../src/cli/run-command.js";
import { openCliContext, type CliContext, type CliRuntime } from "../src/cli/runtime.js";
import { executeSyncPass } from "../src/cli/worker-command.js";
import { executeWork } from "../src/cli/work-command.js";
import { loadConfig } from "../src/cli/runtime.js";
import { createEnvironment, type ProcessLauncher, type StartedProcess } from "../src/environments/index.js";
import { FactoryError } from "../src/errors/factory-error.js";
import { conformingBehaviours } from "../src/evals/index.js";
import { ProjectService } from "../src/projects/index.js";
import { writeProjectConfiguration } from "../src/setup/index.js";
import { approvedReview, technicalBehaviour, userBehaviour } from "./helpers/documentation.js";
import { RoleProvider } from "./helpers/providers.js";
import { createTestRepository, createTestWorkspace } from "./helpers/workspace.js";

const execFileAsync = promisify(execFile);
const CRITERION = "The file answer.txt contains the text 42";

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

async function squashMergeFeatureIntoTest(workspaceRoot: string, featureBranch: string): Promise<string> {
  return withRemoteClone(workspaceRoot, async (clone) => {
    await git(clone, ["checkout", "--quiet", "-B", "test", "origin/test"]);
    await git(clone, ["merge", "--quiet", "--squash", `origin/${featureBranch}`]);
    await git(clone, ["commit", "-q", "-m", "Merge pull request"]);
    const sha = await git(clone, ["rev-parse", "HEAD"]);
    await git(clone, ["push", "--quiet", "origin", "test"]);
    return sha;
  });
}

async function mergeFeatureIntoRemoteMaster(workspaceRoot: string, featureBranch: string): Promise<string> {
  return withRemoteClone(workspaceRoot, async (clone) => {
    await git(clone, ["checkout", "--quiet", "-B", "master", "origin/master"]);
    await git(clone, ["merge", "--quiet", "--no-ff", `origin/${featureBranch}`, "-m", "Merge pull request"]);
    const sha = await git(clone, ["rev-parse", "HEAD"]);
    await git(clone, ["push", "--quiet", "origin", "master"]);
    return sha;
  });
}

class RemoteMergingGitHub extends StubGitHubProvider {
  constructor(private readonly squash: () => Promise<string>) {
    super("example-org/portal");
  }

  override async mergeTestPullRequest(number: number, _operation: OperationContext): Promise<MergeResult> {
    const pullRequest = await this.getPullRequest(number);
    if (pullRequest.draft) {
      throw new FactoryError({ code: "gh_command_failed", message: "Pull Request is still a draft" });
    }
    const mergeCommitOid = await this.squash();
    this.simulateHumanMerge(number, mergeCommitOid);
    return { number, state: "MERGED", mergeCommitOid };
  }
}

class EvalLauncher implements ProcessLauncher {
  start(): StartedProcess {
    return { pid: 4242, stop: async () => undefined };
  }
}

async function prepared(github: StubGitHubProvider = new StubGitHubProvider()) {
  const workspace = await createTestWorkspace();
  const repositoryPath = await createTestRepository(workspace);
  await execFileAsync("git", ["-C", repositoryPath, "branch", "test", "master"]);
  await execFileAsync("git", ["-C", repositoryPath, "push", "--quiet", "origin", "test"]);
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
  const loaded = await loadConfig(runtime);
  new ProjectService(context.database).register({
    id: loaded.config.project.id,
    name: loaded.config.project.name,
    repositoryOwner: loaded.config.project.repository.owner,
    repositoryName: loaded.config.project.repository.name,
    repositoryRemote: loaded.config.project.repository.remote,
    githubProjectOwner: loaded.config.project.github_project.owner,
    githubProjectNumber: loaded.config.project.github_project.number,
    config: loaded.config,
    configHash: loaded.configHash,
  });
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
  return {
    workspace,
    repositoryPath,
    context,
    github,
    dependencies: { providerFactory: () => provider, github, environment },
    release: async () => {
      context.database.close();
      await context.release();
      await workspace.cleanup();
    },
  };
}

async function seedReadyIssue(fixture: Awaited<ReturnType<typeof prepared>>, index: number): Promise<number> {
  const issue = await fixture.github.createIssue({
    title: `Create answer.txt ${index}`,
    body: `The project must contain a file named answer.txt with the text 42.\n\n## Acceptance criteria\n\n- [ ] ${CRITERION}`,
    labels: [],
  }, { run_id: "seed", idempotency_key: `seed:${index}`, request_hash: "a".repeat(64) });
  await fixture.github.setProjectStatus({ issueNumber: issue.number, status: "ready" }, {
    run_id: "seed",
    idempotency_key: `seed:ready:${index}`,
    request_hash: "a".repeat(64),
  });
  return issue.number;
}

async function boardStatus(fixture: Awaited<ReturnType<typeof prepared>>, issueNumber: number): Promise<string> {
  const items = await fixture.github.getProjectItems(1);
  return items.find((item) => item.issueNumber === issueNumber)?.status ?? "";
}

describe("factory sync pass", () => {
  it("never picks tasks from Ready and never posts pickup comments", async () => {
    const fixture = await prepared();
    try {
      const issueNumber = await seedReadyIssue(fixture, 1);
      const pass = await executeSyncPass(fixture.context, fixture.dependencies);
      expect(pass).toEqual({ processed: [], skipped: [] });
      expect(await boardStatus(fixture, issueNumber)).toBe("Ready");
      expect(await fixture.github.getIssueComments(issueNumber)).toHaveLength(0);

      const started = await executeWork(fixture.context, { issue: issueNumber, authorize: true }, fixture.dependencies);
      expect(started).toMatchObject({ state: "local_approval", stop: "human_gate" });
      expect(await boardStatus(fixture, issueNumber)).toBe("In Progress");
    } finally {
      await fixture.release();
    }
  });

  it("moves the card to Review when the production PR opens and to Done after a human merge", async () => {
    let runId = "";
    let fixture!: Awaited<ReturnType<typeof prepared>>;
    const github = new RemoteMergingGitHub(async () => squashMergeFeatureIntoTest(fixture.workspace.root, `factory/${runId}`));
    fixture = await prepared(github);
    try {
      const issueNumber = await seedReadyIssue(fixture, 1);
      const started = await executeWork(fixture.context, { issue: issueNumber, authorize: true }, fixture.dependencies);
      expect(started.state).toBe("local_approval");
      runId = started.runId;
      expect(await boardStatus(fixture, issueNumber)).toBe("In Progress");

      await approveLocal(fixture.context, runId, "user-1");
      const opened = await executeWork(fixture.context, { runId }, fixture.dependencies);
      expect(opened).toMatchObject({ state: "awaiting_master_merge", stop: "human_gate" });
      expect(await boardStatus(fixture, issueNumber)).toBe("Review");

      const run = fixture.context.repository.getRun(runId);
      expect(run.masterPrNumber).toEqual(expect.any(Number));
      const mergeSha = await mergeFeatureIntoRemoteMaster(fixture.workspace.root, `factory/${runId}`);
      fixture.github.simulateHumanMerge(run.masterPrNumber!, mergeSha);

      const completed = await executeSyncPass(fixture.context, fixture.dependencies);
      expect(completed.processed).toHaveLength(1);
      expect(completed.processed[0]).toMatchObject({ issueNumber, result: { state: "done", stop: "completed" } });
      expect(fixture.context.repository.getRun(runId)).toMatchObject({ state: "done", mergeCommitSha: mergeSha });
      expect(await boardStatus(fixture, issueNumber)).toBe("Done");
    } finally {
      await fixture.release();
    }
  });
});
