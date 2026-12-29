import type { OperationContext } from "../../contracts/generated/operation-context.js";
import type { ProjectStatus } from "../../projects/project-status.js";

export interface Issue {
  number: number;
  title: string;
  body: string;
  state: "OPEN" | "CLOSED";
  labels: string[];
  url: string;
}

export interface Comment {
  id: number;
  issueNumber: number;
  body: string;
  url: string;
}

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  draft: boolean;
  url: string;
  mergeCommitOid?: string;
}

export interface Check {
  id: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "neutral" | null;
}

export interface ProjectItem {
  issueNumber: number;
  title?: string;
  status: string;
  statusOptionId?: string;
}

export interface MergeResult {
  number: number;
  state: "MERGED";
  mergeCommitOid: string;
}

export interface IssueInput {
  title: string;
  body: string;
  labels?: string[];
}

export interface PullRequestInput {
  title: string;
  body: string;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  draft?: boolean;
}

export interface GitHubReader {
  getIssue(number: number): Promise<Issue>;
  getIssueComments(number: number): Promise<Comment[]>;
  getPullRequest(number: number): Promise<PullRequest>;
  getPullRequestDiff(number: number): Promise<string>;
  getPullRequestChecks(number: number): Promise<Check[]>;
  getProjectItems(projectNumber: number): Promise<ProjectItem[]>;
}

export interface GitHubWriter {
  createIssue(input: IssueInput, operation: OperationContext): Promise<Issue>;
  updateIssue(number: number, input: Partial<IssueInput> & { state?: "OPEN" | "CLOSED" }, operation: OperationContext): Promise<Issue>;
  addComment(number: number, body: string, operation: OperationContext): Promise<Comment>;
  createPullRequest(input: PullRequestInput, operation: OperationContext): Promise<PullRequest>;
  updatePullRequest(number: number, input: Partial<PullRequestInput>, operation: OperationContext): Promise<PullRequest>;
  setProjectStatus(input: { issueNumber: number; status: ProjectStatus }, operation: OperationContext): Promise<void>;
  mergeTestPullRequest(number: number, operation: OperationContext): Promise<MergeResult>;
  reconcileOperation(idempotencyKey: string): Promise<RemoteOperationState>;
}

export interface RemoteOperationState {
  idempotencyKey: string;
  requestHash?: string;
  state: "confirmed" | "unknown" | "failed";
  result?: unknown;
  error?: string;
}

export type { OperationContext };
