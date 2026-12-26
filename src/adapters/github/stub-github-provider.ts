import { FactoryError } from "../../errors/factory-error.js";
import { PROJECT_STATUS, PROJECT_STATUS_DEFAULT_NAMES, type ProjectStatus } from "../../projects/project-status.js";
import type { OperationContext, Check, Comment, GitHubReader, GitHubWriter, Issue, IssueInput, MergeResult, ProjectItem, PullRequest, PullRequestInput, RemoteOperationState } from "./types.js";

interface Failure {
  method: string;
  outcome: "known" | "unknown";
  apply: boolean;
}

export type StubStatusColumns = Partial<Record<ProjectStatus, { name: string; optionId?: string }>>;

export class StubGitHubProvider implements GitHubReader, GitHubWriter {
  readonly calls: Array<{ method: string; outcome: string }> = [];
  private readonly issues = new Map<number, Issue>();
  private readonly comments = new Map<number, Comment[]>();
  private readonly pullRequests = new Map<number, PullRequest>();
  private readonly projectItems = new Map<number, ProjectItem>();
  private readonly operations = new Map<string, RemoteOperationState>();
  private readonly failures: Failure[] = [];
  private nextIssue = 1;
  private nextComment = 1;
  private nextPullRequest = 1;
  private nextMerge = 1;

  constructor(
    private readonly repository = "example-org/portal",
    private readonly statusColumns: StubStatusColumns = {},
  ) {}

  failNextMutation(method: string, outcome: "known" | "unknown", apply = outcome === "unknown"): void {
    this.failures.push({ method, outcome, apply });
  }

  async getIssue(number: number): Promise<Issue> {
    const issue = this.issues.get(number);
    if (!issue) throw new FactoryError({ code: "issue_not_found", message: `Issue not found: ${number}` });
    return structuredClone(issue);
  }

  async getIssueComments(number: number): Promise<Comment[]> {
    return structuredClone(this.comments.get(number) ?? []);
  }

  async getPullRequest(number: number): Promise<PullRequest> {
    const pullRequest = this.pullRequests.get(number);
    if (!pullRequest) throw new FactoryError({ code: "pull_request_not_found", message: `Pull request not found: ${number}` });
    return structuredClone(pullRequest);
  }

  async getPullRequestDiff(number: number): Promise<string> {
    await this.getPullRequest(number);
    return "diff --git a/README.md b/README.md\n+factory change\n";
  }

  async getPullRequestChecks(_number: number): Promise<Check[]> {
    return [{ id: "stub-check", status: "completed", conclusion: "success" }];
  }

  async getProjectItems(_projectNumber: number): Promise<ProjectItem[]> {
    return [...this.projectItems.values()].map((item) => structuredClone(item));
  }

  async createIssue(input: IssueInput, operation: OperationContext): Promise<Issue> {
    return this.mutate("createIssue", operation, () => {
      const number = this.nextIssue++;
      const issue: Issue = {
        number,
        title: input.title,
        body: input.body,
        state: "OPEN",
        labels: input.labels ?? [],
        url: `https://github.com/${this.repository}/issues/${number}`,
      };
      this.issues.set(number, issue);
      this.projectItems.set(number, this.itemStatus(number, PROJECT_STATUS.backlog));
      return issue;
    });
  }

  async updateIssue(number: number, input: Partial<IssueInput> & { state?: "OPEN" | "CLOSED" }, operation: OperationContext): Promise<Issue> {
    return this.mutate("updateIssue", operation, () => {
      const issue = this.issues.get(number);
      if (!issue) throw new FactoryError({ code: "issue_not_found", message: `Issue not found: ${number}` });
      Object.assign(issue, input);
      return issue;
    });
  }

  async addComment(number: number, body: string, operation: OperationContext): Promise<Comment> {
    return this.mutate("addComment", operation, () => {
      if (!this.issues.has(number)) throw new FactoryError({ code: "issue_not_found", message: `Issue not found: ${number}` });
      const comment: Comment = {
        id: this.nextComment++,
        issueNumber: number,
        body,
        url: `https://github.com/${this.repository}/issues/${number}#issuecomment-${this.nextComment - 1}`,
      };
      const comments = this.comments.get(number) ?? [];
      comments.push(comment);
      this.comments.set(number, comments);
      return comment;
    });
  }

  async createPullRequest(input: PullRequestInput, operation: OperationContext): Promise<PullRequest> {
    return this.mutate("createPullRequest", operation, () => {
      if (!/^[a-f0-9]{40}$/.test(input.headRefOid)) {
        throw new FactoryError({ code: "invalid_head_sha", message: "A valid head SHA is required" });
      }
      const number = this.nextPullRequest++;
      const pullRequest: PullRequest = {
        number,
        title: input.title,
        body: input.body,
        baseRefName: input.baseRefName,
        headRefName: input.headRefName,
        headRefOid: input.headRefOid,
        state: "OPEN",
        draft: input.draft ?? true,
        url: `https://github.com/${this.repository}/pull/${number}`,
      };
      this.pullRequests.set(number, pullRequest);
      return pullRequest;
    });
  }

  async updatePullRequest(number: number, input: Partial<PullRequestInput>, operation: OperationContext): Promise<PullRequest> {
    return this.mutate("updatePullRequest", operation, () => {
      const pullRequest = this.pullRequests.get(number);
      if (!pullRequest) throw new FactoryError({ code: "pull_request_not_found", message: `Pull request not found: ${number}` });
      Object.assign(pullRequest, input);
      return pullRequest;
    });
  }

  async setProjectStatus(input: { issueNumber: number; status: ProjectStatus }, operation: OperationContext): Promise<void> {
    await this.mutate("setProjectStatus", operation, () => {
      if (!this.projectItems.has(input.issueNumber)) {
        throw new FactoryError({ code: "project_item_not_found", message: `Project item not found: ${input.issueNumber}` });
      }
      this.projectItems.set(input.issueNumber, this.itemStatus(input.issueNumber, input.status));
      return undefined;
    });
  }

  private itemStatus(issueNumber: number, status: ProjectStatus): ProjectItem {
    const column = this.statusColumns[status];
    const name = column?.name ?? PROJECT_STATUS_DEFAULT_NAMES[status];
    return {
      issueNumber,
      status: name,
      ...(column?.optionId ? { statusOptionId: column.optionId } : {}),
    };
  }

  async mergeTestPullRequest(number: number, operation: OperationContext): Promise<MergeResult> {
    return this.mutate("mergeTestPullRequest", operation, () => {
      const pullRequest = this.pullRequests.get(number);
      if (!pullRequest) throw new FactoryError({ code: "pull_request_not_found", message: `Pull request not found: ${number}` });
      if (pullRequest.baseRefName !== "test") {
        throw new FactoryError({ code: "master_merge_forbidden", message: "Only a pull request targeting test can be merged" });
      }
      if (operation.expected_head_sha && operation.expected_head_sha !== pullRequest.headRefOid) {
        throw new FactoryError({ code: "head_mismatch", message: "Pull request HEAD changed before merge" });
      }
      if (pullRequest.state !== "OPEN") {
        if (pullRequest.state === "MERGED" && pullRequest.mergeCommitOid) {
          return { number, state: "MERGED", mergeCommitOid: pullRequest.mergeCommitOid };
        }
        throw new FactoryError({ code: "pull_request_not_open", message: `Pull request is ${pullRequest.state}` });
      }
      const mergeCommitOid = this.nextMergeSha();
      pullRequest.state = "MERGED";
      pullRequest.mergeCommitOid = mergeCommitOid;
      return { number, state: "MERGED", mergeCommitOid };
    });
  }

  simulateHumanMerge(number: number, mergeCommitOid: string): void {
    const pullRequest = this.pullRequests.get(number);
    if (!pullRequest) throw new FactoryError({ code: "pull_request_not_found", message: `Pull request not found: ${number}` });
    pullRequest.state = "MERGED";
    pullRequest.mergeCommitOid = mergeCommitOid;
  }

  async reconcileOperation(idempotencyKey: string): Promise<RemoteOperationState> {
    const operation = this.operations.get(idempotencyKey);
    if (!operation) throw new FactoryError({ code: "remote_operation_not_found", message: "Remote operation not found" });
    return structuredClone(operation);
  }

  private nextMergeSha(): string {
    return (this.nextMerge++).toString(16).padStart(40, "0");
  }

  private mutate<T>(method: string, operation: OperationContext, apply: () => T): T {
    const existing = this.operations.get(operation.idempotency_key);
    if (existing) {
      if (existing.requestHash !== operation.request_hash) {
        throw new FactoryError({ code: "idempotency_conflict", message: "Idempotency key was reused with different content" });
      }
      this.calls.push({ method, outcome: "idempotent_replay" });
      if (existing.state === "unknown") existing.state = "confirmed";
      return existing.result as T;
    }

    const failureIndex = this.failures.findIndex((failure) => failure.method === method);
    const failure = failureIndex >= 0 ? this.failures.splice(failureIndex, 1)[0] : undefined;
    try {
      if (failure?.outcome === "known") {
        if (failure.apply) apply();
        throw new FactoryError({ code: "remote_mutation_failed", message: `Remote mutation failed: ${method}` });
      }
      const result = apply();
      const state = failure?.outcome === "unknown" ? "unknown" : "confirmed";
      this.operations.set(operation.idempotency_key, {
        idempotencyKey: operation.idempotency_key,
        requestHash: operation.request_hash,
        state,
        result,
      });
      this.calls.push({ method, outcome: state });
      if (failure?.outcome === "unknown") {
        throw new FactoryError({
          code: "remote_response_lost",
          message: `Remote response lost for ${method}`,
          outcome: "unknown",
        });
      }
      return result;
    } catch (error) {
      if (error instanceof FactoryError && error.outcome === "unknown") throw error;
      if (failure) {
        this.operations.set(operation.idempotency_key, {
          idempotencyKey: operation.idempotency_key,
          requestHash: operation.request_hash,
          state: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
        this.calls.push({ method, outcome: "failed" });
      }
      throw error;
    }
  }
}
