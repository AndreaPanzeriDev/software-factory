import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FactoryError } from "../../errors/factory-error.js";
import type { HealthResult } from "../../agents/provider.js";
import type { ProjectStatus, StatusColumns } from "../../projects/project-status.js";
import { statusColumnNameCandidates } from "../../projects/project-status.js";
import type {
  Check,
  Comment,
  GitHubReader,
  GitHubWriter,
  Issue,
  IssueInput,
  MergeResult,
  OperationContext,
  ProjectItem,
  PullRequest,
  PullRequestInput,
  RemoteOperationState,
} from "./types.js";

const execFileAsync = promisify(execFile);

export interface GhResult {
  stdout: string;
  stderr: string;
  code: number;
  error?: unknown;
}

export interface GhExecutor {
  run(args: string[]): Promise<GhResult>;
}

interface ProjectItemsData {
  repositoryOwner: {
    projectV2: {
      items: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{
          content: { number?: number; title?: string } | null;
          fieldValueByName: { name?: string; optionId?: string } | null;
        }>;
      };
    };
  } | null;
}

interface ProjectOption {
  id: string;
  name: string;
}

interface ProjectStatusInfo {
  projectId: string;
  fieldId: string;
  options: ProjectOption[];
}

export const defaultGhExecutor: GhExecutor = {
  async run(args) {
    try {
      // External CLI: a stuck network must fail as an unknown outcome, not hang the Core forever.
      const { stdout, stderr } = await execFileAsync("gh", args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000 });
      return { stdout, stderr, code: 0 };
    } catch (error) {
      const failure = error as { code?: number | string; stdout?: string; stderr?: string; message: string };
      return {
        stdout: failure.stdout ?? "",
        stderr: failure.stderr ?? failure.message,
        code: typeof failure.code === "number" ? failure.code : -1,
        error: failure,
      };
    }
  },
};

export interface GhGitHubProviderOptions {
  repository: string;
  owner: string;
  projectNumber: number;
  /** Only pull requests targeting this branch may be merged. */
  testBranch: string;
  executor?: GhExecutor;
  /** How many times the authoritative marker scan is repeated before the outcome stays unknown. */
  reconcileAttempts?: number;
  /** Delay between those scans, in milliseconds. */
  reconcileDelayMs?: number;
  /** Configured `project.github_project.status_columns` mapping (factory stage → GitHub Status option ID). */
  statusColumns?: Partial<StatusColumns>;
}

function marker(key: string, type: string): string {
  return `<!-- factory-op:${key} type=${type} -->`;
}

function delay(milliseconds: number): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** GitHub adapter backed by the authenticated `gh` CLI. Only test-branch pull requests can be merged. */
export class GhGitHubProvider implements GitHubReader, GitHubWriter {
  private readonly executor: GhExecutor;
  private projectCache: ProjectStatusInfo | null = null;

  constructor(private readonly options: GhGitHubProviderOptions) {
    this.executor = options.executor ?? defaultGhExecutor;
  }

  async getIssue(number: number): Promise<Issue> {
    const data = await this.json<{ number: number; title: string; body: string; state: string; labels: Array<{ name: string }>; url: string }>(
      ["issue", "view", String(number), "--repo", this.options.repository, "--json", "number,title,body,state,labels,url"],
    );
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? "",
      state: data.state === "CLOSED" ? "CLOSED" : "OPEN",
      labels: (data.labels ?? []).map((label) => label.name),
      url: data.url,
    };
  }

  async getIssueComments(number: number): Promise<Comment[]> {
    const pages = await this.json<Array<Array<{ id: number; body: string; html_url: string }>>>(
      ["api", `repos/${this.options.repository}/issues/${number}/comments?per_page=100`, "--paginate", "--slurp"],
    );
    return pages.flat().map((comment) => ({
      id: comment.id,
      issueNumber: number,
      body: comment.body ?? "",
      url: comment.html_url,
    }));
  }

  async getPullRequest(number: number): Promise<PullRequest> {
    const data = await this.json<{
      number: number;
      title: string;
      body: string;
      baseRefName: string;
      headRefName: string;
      headRefOid: string;
      state: string;
      isDraft: boolean;
      url: string;
      mergeCommit?: { oid?: string } | null;
    }>(["pr", "view", String(number), "--repo", this.options.repository, "--json", "number,title,body,baseRefName,headRefName,headRefOid,state,isDraft,url,mergeCommit"]);
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? "",
      baseRefName: data.baseRefName,
      headRefName: data.headRefName,
      headRefOid: data.headRefOid,
      state: data.state === "MERGED" ? "MERGED" : data.state === "CLOSED" ? "CLOSED" : "OPEN",
      draft: data.isDraft,
      url: data.url,
      ...(data.mergeCommit?.oid ? { mergeCommitOid: data.mergeCommit.oid } : {}),
    };
  }

  async getPullRequestDiff(number: number): Promise<string> {
    const result = await this.run(["pr", "diff", String(number), "--repo", this.options.repository]);
    return result.stdout;
  }

  async getPullRequestChecks(number: number): Promise<Check[]> {
    const checks = await this.json<Array<{ name: string; state: string }>>(
      ["pr", "checks", String(number), "--repo", this.options.repository, "--json", "name,state"],
      { allowFailure: true },
    );
    return checks.map((check) => {
      const state = (check.state ?? "").toUpperCase();
      const concluded = ["SUCCESS", "FAILURE", "ERROR", "NEUTRAL", "SKIPPED", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"].includes(state);
      return {
        id: check.name,
        status: concluded ? "completed" as const : state === "IN_PROGRESS" ? "in_progress" as const : "queued" as const,
        conclusion: state === "SUCCESS" ? "success" as const
          : ["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED"].includes(state) ? "failure" as const
            : state === "NEUTRAL" ? "neutral" as const : null,
      };
    });
  }

  async getProjectItems(projectNumber: number): Promise<ProjectItem[]> {
    const items: ProjectItem[] = [];
    let after: string | null = null;
    for (;;) {
      const page = await this.projectItemsPage(projectNumber, after);
      items.push(...page.items);
      if (!page.nextCursor) break;
      after = page.nextCursor;
    }
    return items;
  }

  private async projectItemsPage(projectNumber: number, after: string | null): Promise<{ items: ProjectItem[]; nextCursor: string | null }> {
    const query = after
      ? "query($owner:String!,$number:Int!,$after:String!){repositoryOwner(login:$owner){... on User { projectV2(number:$number){items(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{content{... on Issue{number title}} fieldValueByName(name:\"Status\"){... on ProjectV2ItemFieldSingleSelectValue{name optionId}}}}} ... on Organization { projectV2(number:$number){items(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{content{... on Issue{number title}} fieldValueByName(name:\"Status\"){... on ProjectV2ItemFieldSingleSelectValue{name optionId}}}}} }}"
      : "query($owner:String!,$number:Int!){repositoryOwner(login:$owner){... on User { projectV2(number:$number){items(first:100){pageInfo{hasNextPage endCursor} nodes{content{... on Issue{number title}} fieldValueByName(name:\"Status\"){... on ProjectV2ItemFieldSingleSelectValue{name optionId}}}}} ... on Organization { projectV2(number:$number){items(first:100){pageInfo{hasNextPage endCursor} nodes{content{... on Issue{number title}} fieldValueByName(name:\"Status\"){... on ProjectV2ItemFieldSingleSelectValue{name optionId}}}}} }}";
    const variables: Record<string, unknown> = after
      ? { owner: this.options.owner, number: projectNumber, after }
      : { owner: this.options.owner, number: projectNumber };
    const data = await this.graphql<ProjectItemsData>(query, variables);
    const connection = data.repositoryOwner?.projectV2?.items;
    if (!connection) throw new FactoryError({ code: "project_not_found", message: `Project ${projectNumber} not found` });
    const items: ProjectItem[] = [];
    for (const node of connection.nodes) {
      if (node.content?.number === undefined) continue;
      items.push({
        issueNumber: node.content.number,
        ...(node.content.title ? { title: node.content.title } : {}),
        status: node.fieldValueByName?.name ?? "",
        ...(node.fieldValueByName?.optionId ? { statusOptionId: node.fieldValueByName.optionId } : {}),
      });
    }
    return { items, nextCursor: connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null };
  }

  async createIssue(input: IssueInput, operation: OperationContext): Promise<Issue> {
    const args = ["api", "-X", "POST", `repos/${this.options.repository}/issues`, "-f", `title=${input.title}`, "-f", `body=${input.body}\n\n${marker(operation.idempotency_key, "create_issue")}`];
    for (const label of input.labels ?? []) args.push("-f", `labels[]=${label}`);
    const data = await this.json<{ number: number; title: string; body: string; state: string; labels: Array<{ name: string }>; html_url: string }>(args);
    return { number: data.number, title: data.title, body: data.body ?? "", state: data.state === "CLOSED" ? "CLOSED" : "OPEN", labels: (data.labels ?? []).map((label) => label.name), url: data.html_url };
  }

  async updateIssue(number: number, input: Partial<IssueInput> & { state?: "OPEN" | "CLOSED" }, _operation: OperationContext): Promise<Issue> {
    const args = ["api", "-X", "PATCH", `repos/${this.options.repository}/issues/${number}`];
    if (input.title !== undefined) args.push("-f", `title=${input.title}`);
    if (input.body !== undefined) args.push("-f", `body=${input.body}`);
    if (input.state !== undefined) args.push("-f", `state=${input.state.toLowerCase()}`);
    for (const label of input.labels ?? []) args.push("-f", `labels[]=${label}`);
    const data = await this.json<{ number: number; title: string; body: string; state: string; labels: Array<{ name: string }>; html_url: string }>(args);
    return { number: data.number, title: data.title, body: data.body ?? "", state: data.state === "CLOSED" ? "CLOSED" : "OPEN", labels: (data.labels ?? []).map((label) => label.name), url: data.html_url };
  }

  async addComment(number: number, body: string, operation: OperationContext): Promise<Comment> {
    const data = await this.json<{ id: number; body: string; html_url: string }>([
      "api", "-X", "POST", `repos/${this.options.repository}/issues/${number}/comments`,
      "-f", `body=${body}\n\n${marker(operation.idempotency_key, "add_comment")}`,
    ]);
    return { id: data.id, issueNumber: number, body: data.body ?? "", url: data.html_url };
  }

  async createPullRequest(input: PullRequestInput, operation: OperationContext): Promise<PullRequest> {
    const data = await this.json<{ number: number; title: string; body: string; base: { ref: string }; head: { ref: string; sha: string }; state: string; draft?: boolean; html_url: string }>([
      "api", "-X", "POST", `repos/${this.options.repository}/pulls`,
      "-f", `title=${input.title}`,
      "-f", `head=${input.headRefName}`,
      "-f", `base=${input.baseRefName}`,
      "-f", `body=${input.body}\n\n${marker(operation.idempotency_key, "create_pull_request")}`,
      "-F", `draft=${input.draft === false ? "false" : "true"}`,
    ]);
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? "",
      baseRefName: data.base.ref,
      headRefName: data.head.ref,
      headRefOid: data.head.sha,
      state: data.state === "CLOSED" ? "CLOSED" : data.state === "MERGED" ? "MERGED" : "OPEN",
      draft: data.draft === true,
      url: data.html_url,
    };
  }

  async updatePullRequest(number: number, input: Partial<PullRequestInput>, _operation: OperationContext): Promise<PullRequest> {
    const args = ["api", "-X", "PATCH", `repos/${this.options.repository}/pulls/${number}`];
    if (input.title !== undefined) args.push("-f", `title=${input.title}`);
    if (input.body !== undefined) args.push("-f", `body=${input.body}`);
    if (input.baseRefName !== undefined) args.push("-f", `base=${input.baseRefName}`);
    if (args.length > 4) await this.run(args);
    if (input.draft !== undefined) {
      const { node_id } = await this.json<{ node_id: string }>(["api", `repos/${this.options.repository}/pulls/${number}`]);
      await this.graphql(
        input.draft
          ? "mutation($id:ID!){markPullRequestAsDraft(input:{pullRequestId:$id}){pullRequest{isDraft}}}"
          : "mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}",
        { id: node_id },
      );
    }
    return this.getPullRequest(number);
  }

  async setProjectStatus(input: { issueNumber: number; status: ProjectStatus }, _operation: OperationContext): Promise<void> {
    const project = await this.project();
    const optionId = this.resolveStatusOptionId(project, input.status);
    const { node_id: contentId } = await this.json<{ node_id: string }>(["api", `repos/${this.options.repository}/issues/${input.issueNumber}`]);
    const existing = await this.graphql<{
      node: {
        projectItems?: {
          nodes?: Array<{
            id: string;
            project: { id: string };
            fieldValueByName?: { name?: string; optionId?: string } | null;
          }>;
        };
      } | null;
    }>(
      "query($content:ID!){node(id:$content){... on Issue{projectItems(first:100){nodes{id project{id} fieldValueByName(name:\"Status\"){... on ProjectV2ItemFieldSingleSelectValue{name optionId}}}}}}}",
      { content: contentId },
    );
    const current = existing.node?.projectItems?.nodes?.find((item) => item.project.id === project.projectId);
    if (current?.fieldValueByName?.optionId === optionId) return;
    const itemId = current?.id ?? (await this.graphql<{ addProjectV2ItemById: { item: { id: string } } }>(
      "mutation($project:ID!,$content:ID!){addProjectV2ItemById(input:{projectId:$project,contentId:$content}){item{id}}}",
      { project: project.projectId, content: contentId },
    )).addProjectV2ItemById.item.id;
    await this.graphql(
      "mutation($project:ID!,$item:ID!,$field:ID!,$option:String!){updateProjectV2ItemFieldValue(input:{projectId:$project,itemId:$item,fieldId:$field,value:{singleSelectOptionId:$option}}){projectV2Item{id}}}",
      { project: project.projectId, item: itemId, field: project.fieldId, option: optionId },
    );
  }

  async mergeTestPullRequest(number: number, operation: OperationContext): Promise<MergeResult> {
    const pullRequest = await this.getPullRequest(number);
    if (pullRequest.state === "MERGED" && pullRequest.mergeCommitOid) {
      return { number, state: "MERGED", mergeCommitOid: pullRequest.mergeCommitOid };
    }
    if (pullRequest.baseRefName !== this.options.testBranch) {
      throw new FactoryError({
        code: "master_merge_forbidden",
        message: `Only a pull request targeting ${this.options.testBranch} can be merged`,
        details: { base: pullRequest.baseRefName },
      });
    }
    if (operation.expected_head_sha && operation.expected_head_sha !== pullRequest.headRefOid) {
      throw new FactoryError({ code: "head_mismatch", message: "Pull request HEAD changed before merge" });
    }
    const data = await this.json<{ merged: boolean; sha: string; message?: string }>([
      "api", "-X", "PUT", `repos/${this.options.repository}/pulls/${number}/merge`,
      "-f", "merge_method=squash", "-f", `sha=${pullRequest.headRefOid}`,
    ]);
    if (!data.merged) {
      throw new FactoryError({ code: "pr_merge_rejected", message: data.message ?? "GitHub refused the merge" });
    }
    return { number, state: "MERGED", mergeCommitOid: data.sha };
  }

  async reconcileOperation(idempotencyKey: string): Promise<RemoteOperationState> {
    const needle = `factory-op:${idempotencyKey}`;
    const data = await this.json<{ items: Array<{ number: number; pull_request?: unknown }> }>([
      "api", "-X", "GET", "search/issues",
      "-f", `q=repo:${this.options.repository} "${needle}" in:body`,
      "-f", "per_page=20",
    ]);
    const found = data.items[0];
    if (found) {
      return {
        idempotencyKey,
        state: "confirmed",
        result: { number: found.number, kind: found.pull_request ? "pull_request" : "issue" },
      };
    }

    // GitHub search is eventually consistent, so a fresh marker may not be indexed yet.
    // Scan the most recent issues and pull requests directly, repeating the scan a few times
    // because a just-created issue can also be briefly absent from the listing.
    const attempts = Math.max(1, this.options.reconcileAttempts ?? 3);
    let recent: Array<{ number: number; body?: string | null; pull_request?: unknown }> = [];
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) await delay(this.options.reconcileDelayMs ?? 1500);
      recent = await this.json<Array<{ number: number; body?: string | null; pull_request?: unknown }>>([
        "api", "-X", "GET", `repos/${this.options.repository}/issues`,
        "-f", "state=all", "-f", "per_page=100", "-f", "sort=created", "-f", "direction=desc",
      ]);
      const direct = recent.find((entry) => (entry.body ?? "").includes(needle));
      if (direct) {
        return {
          idempotencyKey,
          state: "confirmed",
          result: { number: direct.number, kind: direct.pull_request ? "pull_request" : "issue" },
        };
      }
    }

    // Not finding the marker is not proof that nothing happened: a comment marker can live
    // on an issue outside the scanned window. The outcome stays unknown and must not be retried.
    return {
      idempotencyKey,
      state: "unknown",
      error: `marker not found in search or in the ${recent.length} most recent issues after ${attempts} scan(s)`,
    };
  }

  private async project(): Promise<ProjectStatusInfo> {
    if (!this.projectCache) {
      const data = await this.graphql<{
        repositoryOwner: { projectV2: { id: string; fields: { nodes: Array<{ id: string; name: string; options?: Array<{ id: string; name: string }> }> } } } | null;
      }>(
        "query($owner:String!,$number:Int!){repositoryOwner(login:$owner){... on User { projectV2(number:$number){id fields(first:50){nodes{... on ProjectV2SingleSelectField{id name options{id name}}}}}} ... on Organization { projectV2(number:$number){id fields(first:50){nodes{... on ProjectV2SingleSelectField{id name options{id name}}}}}} }}",
        { owner: this.options.owner, number: this.options.projectNumber },
      );
      const project = data.repositoryOwner?.projectV2;
      const field = project?.fields.nodes.find((node) => node.name === "Status" && node.options);
      if (!project || !field?.options) {
        throw new FactoryError({ code: "project_status_field_missing", message: "The project has no Status single-select field" });
      }
      this.projectCache = {
        projectId: project.id,
        fieldId: field.id,
        options: field.options.map((option) => ({ id: option.id, name: option.name })),
      };
    }
    return this.projectCache;
  }

  /** Resolves a logical factory stage to the GitHub Status option ID. */
  private resolveStatusOptionId(project: ProjectStatusInfo, status: ProjectStatus): string {
    const configured = this.options.statusColumns?.[status];
    if (configured) {
      const mapped = project.options.find((option) => option.id === configured);
      if (!mapped) {
        throw new FactoryError({
          code: "project_status_column_missing",
          message: `The configured column for the ${status} stage (option ${configured}) is not present in the Project Status field. Re-run factory onboard to update the mapping.`,
          details: { stage: status, optionId: configured, available: project.options },
        });
      }
      return mapped.id;
    }
    for (const name of statusColumnNameCandidates(status)) {
      const match = project.options.find((option) => option.name === name);
      if (match) return match.id;
    }
    throw new FactoryError({
      code: "project_status_column_missing",
      message: `No Status column matches the ${status} stage. Re-run factory onboard to map the board columns.`,
      details: { stage: status, expected: statusColumnNameCandidates(status), available: project.options },
    });
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [name, value] of Object.entries(variables)) {
      if (typeof value === "string") {
        // Raw string fields must stay strings even when they look numeric (for example
        // GitHub's digit-only "Done" status option ID); -F would coerce them to numbers.
        args.push("-f", `${name}=${value}`);
      } else {
        args.push("-F", `${name}=${value === null ? "null" : typeof value === "object" ? JSON.stringify(value) : String(value)}`);
      }
    }
    const payload = await this.json<{ data?: T; errors?: Array<{ message: string }> }>(args);
    if (payload.errors?.length) {
      throw new FactoryError({ code: "gh_graphql_failed", message: payload.errors.map((error) => error.message).join("; ") });
    }
    if (!payload.data) throw new FactoryError({ code: "gh_graphql_failed", message: "GitHub returned no GraphQL data" });
    return payload.data;
  }

  private async json<T>(args: string[], options: { allowFailure?: boolean } = {}): Promise<T> {
    const result = await this.run(args, options);
    if (!result.stdout.trim()) return [] as unknown as T;
    try {
      return JSON.parse(result.stdout) as T;
    } catch (error) {
      throw new FactoryError({ code: "gh_output_invalid", message: `Unable to parse gh output for: ${args.join(" ")}`, cause: error });
    }
  }

  private async run(args: string[], options: { allowFailure?: boolean } = {}): Promise<GhResult> {
    const result = await this.executor.run(args);
    if (result.error) {
      const failure = result.error as { code?: number | string; killed?: boolean; signal?: string; message: string };
      if (failure.code === "ENOENT") {
        throw new FactoryError({ code: "gh_not_installed", message: "The GitHub CLI (gh) is not installed" });
      }
      if (failure.killed || failure.signal || failure.code === undefined) {
        throw new FactoryError({
          code: "gh_response_unknown",
          message: `The gh command ended without a result: ${args.join(" ")}`,
          outcome: "unknown",
          cause: failure,
        });
      }
      throw new FactoryError({ code: "gh_command_failed", message: `gh failed: ${args.join(" ")}`, details: { stderr: result.stderr }, cause: failure });
    }
    if (result.code !== 0 && !options.allowFailure) {
      throw new FactoryError({ code: "gh_command_failed", message: `gh failed: ${args.join(" ")}`, details: { stderr: result.stderr, code: result.code } });
    }
    return result;
  }
}

/** Read-only readiness check for the GitHub CLI and the authenticated account. */
export async function githubReadiness(executor: GhExecutor = defaultGhExecutor): Promise<HealthResult> {
  const version = await executor.run(["--version"]);
  if (version.error || version.code !== 0) {
    return { status: "unavailable", checks: [{ id: "gh_installed", status: "failed", detail: version.stderr }] };
  }
  const auth = await executor.run(["auth", "status"]);
  if (auth.code !== 0) {
    return { status: "unavailable", checks: [{ id: "gh_installed", status: "passed" }, { id: "gh_authenticated", status: "failed", detail: auth.stderr }] };
  }
  const user = await executor.run(["api", "user", "--jq", ".login"]);
  const checks = [
    { id: "gh_installed", status: "passed" as const },
    { id: "gh_authenticated", status: "passed" as const },
  ];
  if (user.code === 0 && user.stdout.trim()) checks.push({ id: "gh_user", status: "passed" as const });
  return { status: "healthy", checks };
}
