import { randomUUID } from "node:crypto";
import { FactoryError } from "../errors/factory-error.js";
import type { AgentProvider } from "../agents/provider.js";
import type { ProjectAgentRunner } from "../agents/runner.js";
import type { IntakeResult } from "../contracts/generated/intake-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { GitHubReader, GitHubWriter } from "../adapters/github/types.js";
import type { WorkItemRecord, WorkRepository } from "../persistence/work.js";
import { PROJECT_STATUS, type ProjectStatus } from "../projects/project-status.js";
import { InputRequestRepository } from "../persistence/input-requests.js";
import { attemptPrompt } from "../agents/prompt.js";
import { formatClarificationHistory, normalizeQuestionPrompts } from "../questions/index.js";
import { runRemoteOperation } from "../remote/operations.js";
import { SkillRegistry } from "../skills/registry.js";

export interface IntakeDraftResult {
  workItem: WorkItemRecord;
  result: IntakeResult;
}

export class IntakeService {
  constructor(
    private readonly repository: WorkRepository,
    private readonly runner: ProjectAgentRunner,
  ) {}

  /** Runs the intake role. No GitHub issue is created by this step. */
  async draft(input: {
    projectId: string;
    baseSha: string;
    workspacePath: string;
    request: string;
    attemptId?: string;
    taskId?: string;
    workItemId?: string;
    title?: string;
    provider: AgentProvider;
    model?: string;
    skillVersions?: Record<string, string>;
  }): Promise<IntakeDraftResult> {
    const workItem = input.workItemId
      ? this.repository.getWorkItem(input.workItemId)
      : this.repository.createDraftWorkItem({
          id: `draft-${randomUUID()}`,
          projectId: input.projectId,
          title: input.title ?? "Untitled request",
          body: input.request,
          acceptanceCriteria: [],
        });

    const task: TaskEnvelope = {
      schema_version: 1,
      task_id: input.taskId ?? `task-intake-${randomUUID()}`,
      run_id: `project:${input.projectId}`,
      attempt_id: input.attemptId ?? `attempt-intake-${randomUUID()}`,
      role: "intake",
      project: { id: input.projectId, name: input.projectId, repository: { owner: "project", name: "project", remote: "https://github.com/project/project" } },
      work_item: {
        id: workItem.id,
        github_issue_number: workItem.githubIssueNumber,
        title: workItem.title,
        body: `${workItem.body}\n\nRequest: ${input.request}`,
        acceptance_criteria: workItem.acceptanceCriteria,
      },
      base_sha: input.baseSha,
      workspace_path: input.workspacePath,
      allowed_tools: ["read"],
      context_policy: {
        allow_source: true,
        allow_diff: false,
        allow_builder_summary: false,
        allow_external_docs: true,
        allowed_paths: ["."],
      },
      constraints: { instructions: ["Facts must be looked up; decisions belong to the user."] },
      inputs: { request: input.request },
      budget: { max_seconds: 300 },
    };
    const inputRequests = new InputRequestRepository(this.repository.database);
    const history = formatClarificationHistory(inputRequests.listAnsweredForIntake(workItem.id));
    if (history) {
      task.inputs = { ...task.inputs, clarifications: history };
      task.prompt = `${task.prompt ?? attemptPrompt(task)}\n\n## Human answers to earlier clarification questions\n${history}\nDo not ask these again; incorporate the answers into your result.`;
    }

    const attempt = await this.runner.execute({
      provider: input.provider,
      task,
      ...(input.model ? { model: input.model } : {}),
      skillVersions: input.skillVersions ?? SkillRegistry.load().versions(),
    });
    if (attempt.status !== "completed") {
      throw new FactoryError({
        code: "intake_not_completed",
        message: `Intake ended with status ${attempt.status}`,
        details: { status: attempt.status, failure: attempt.failure_reason ?? null },
      });
    }
    inputRequests.markSubmittedIntakeResumed(workItem.id);
    const result = attempt.result as IntakeResult;
    if (result.outcome === "needs_input") {
      const existing = inputRequests.findActiveForIntake(workItem.id);
      if (!existing) {
        inputRequests.create({
          id: `input-${randomUUID()}`,
          projectId: input.projectId,
          runId: null,
          workItemId: workItem.id,
          role: "intake",
          stage: "intake",
          round: inputRequests.nextRoundForWorkItem(workItem.id),
          questions: normalizeQuestionPrompts(result.open_questions.map((question) => ({ question }))),
          context: result.rationale ?? attempt.summary,
        });
      }
      return { workItem: this.repository.getWorkItem(workItem.id), result };
    }
    if (result.outcome === "no_issue_needed") return { workItem, result };

    const updated = this.repository.updateDraft({
      id: workItem.id,
      title: result.title || workItem.title,
      body: result.body || workItem.body,
      acceptanceCriteria: result.acceptance_criteria,
      ...(result.kind ? { kind: result.kind } : {}),
      ...(result.complexity ? { complexity: result.complexity } : {}),
      ...(result.documentation_impact ? { documentationImpact: result.documentation_impact } : {}),
    });
    return { workItem: updated, result };
  }

  /** Creates the GitHub issue only after explicit user approval; the item stays out of Ready. */
  async approveDraft(input: {
    workItemId: string;
    github: GitHubReader & GitHubWriter;
    labels?: string[];
    backlogStatus?: ProjectStatus;
  }): Promise<WorkItemRecord> {
    const workItem = this.repository.getWorkItem(input.workItemId);
    if (workItem.githubIssueNumber !== null) return workItem;
    if (!workItem.title.trim() || workItem.acceptanceCriteria.length === 0) {
      throw new FactoryError({
        code: "draft_not_ready",
        message: "A draft needs a title and acceptance criteria before approval",
      });
    }
    const body = [
      workItem.body.trim(),
      "",
      "## Acceptance criteria",
      ...workItem.acceptanceCriteria.map((criterion) => `- [ ] ${criterion}`),
    ].join("\n");
    const labels = input.labels ?? ["factory"];
    const issueNumber = Number(await runRemoteOperation(this.repository, {
      key: `intake:${workItem.id}:create-issue`,
      type: "create_issue",
      payload: { title: workItem.title, body, labels },
      execute: (operation) => input.github.createIssue({ title: workItem.title, body, labels }, operation),
      reference: (issue) => String(issue.number),
    }));
    const attached = this.repository.attachIssue({ id: workItem.id, issueNumber });
    const backlogStatus = input.backlogStatus ?? PROJECT_STATUS.backlog;
    await runRemoteOperation(this.repository, {
      key: `intake:${workItem.id}:backlog`,
      type: "set_project_status",
      payload: { issueNumber, status: backlogStatus },
      execute: (operation) => input.github.setProjectStatus({ issueNumber, status: backlogStatus }, operation),
      reference: () => String(issueNumber),
    });
    return attached;
  }
}
