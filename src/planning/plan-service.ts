import { randomUUID } from "node:crypto";
import { FactoryError } from "../errors/factory-error.js";
import type { AgentProvider } from "../agents/provider.js";
import type { ProjectAgentRunner } from "../agents/runner.js";
import type { GitHubReader, GitHubWriter } from "../adapters/github/types.js";
import type { PlanResult, Ticket } from "../contracts/generated/plan-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { PlanRecord, WorkRepository } from "../persistence/work.js";
import { PROJECT_STATUS, type ProjectStatus } from "../projects/project-status.js";
import { runRemoteOperation } from "../remote/operations.js";
import { SkillRegistry } from "../skills/registry.js";

export interface PublishedTicket {
  ticketId: string;
  workItemId: string;
  issueNumber: number;
}

export class PlanService {
  constructor(
    private readonly repository: WorkRepository,
    private readonly runner: ProjectAgentRunner,
  ) {}

  /** Returns ticket ids in dependency order and rejects unknown blockers and cycles. */
  topologicalOrder(tickets: Ticket[]): string[] {
    const byId = new Map<string, Ticket>();
    for (const ticket of tickets) {
      if (byId.has(ticket.id)) throw new FactoryError({ code: "plan_duplicate_ticket", message: `Duplicate ticket id: ${ticket.id}` });
      byId.set(ticket.id, ticket);
    }
    for (const ticket of tickets) {
      for (const blocker of ticket.blocked_by) {
        if (blocker === ticket.id) throw new FactoryError({ code: "plan_self_dependency", message: `Ticket ${ticket.id} blocks itself` });
        if (!byId.has(blocker)) throw new FactoryError({ code: "plan_unknown_blocker", message: `Ticket ${ticket.id} is blocked by unknown ticket ${blocker}` });
      }
    }
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const order: string[] = [];
    const visit = (id: string): void => {
      if (visited.has(id)) return;
      if (visiting.has(id)) throw new FactoryError({ code: "plan_dependency_cycle", message: `Ticket graph contains a cycle at ${id}` });
      visiting.add(id);
      for (const blocker of byId.get(id)!.blocked_by) visit(blocker);
      visiting.delete(id);
      visited.add(id);
      order.push(id);
    };
    for (const ticket of tickets) visit(ticket.id);
    return order;
  }

  async draft(input: {
    projectId: string;
    baseSha: string;
    workspacePath: string;
    request: string;
    sourceWorkItemId?: string;
    attemptId?: string;
    taskId?: string;
    provider: AgentProvider;
    model?: string;
    skillVersions?: Record<string, string>;
  }): Promise<PlanRecord> {
    const task: TaskEnvelope = {
      schema_version: 1,
      task_id: input.taskId ?? `task-plan-${randomUUID()}`,
      run_id: `project:${input.projectId}`,
      attempt_id: input.attemptId ?? `attempt-plan-${randomUUID()}`,
      role: "plan",
      project: { id: input.projectId, name: input.projectId, repository: { owner: "project", name: "project", remote: "https://github.com/project/project" } },
      work_item: {
        id: input.sourceWorkItemId ?? "planning",
        github_issue_number: null,
        title: "Planning request",
        body: input.request,
        acceptance_criteria: [],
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
      constraints: { instructions: ["Split work into vertical slices; every ticket must be independently verifiable."] },
      inputs: { request: input.request },
      budget: { max_seconds: 300 },
    };
    const attempt = await this.runner.execute({
      provider: input.provider,
      task,
      ...(input.model ? { model: input.model } : {}),
      skillVersions: input.skillVersions ?? SkillRegistry.load().versions(),
    });
    if (attempt.status !== "completed") {
      throw new FactoryError({
        code: "plan_not_completed",
        message: `Planning ended with status ${attempt.status}`,
        details: { status: attempt.status, failure: attempt.failure_reason ?? null },
      });
    }
    const result = attempt.result as unknown as PlanResult;
    this.topologicalOrder(result.tickets);
    return this.repository.createPlan({
      id: `plan-${randomUUID()}`,
      projectId: input.projectId,
      ...(input.sourceWorkItemId ? { sourceWorkItemId: input.sourceWorkItemId } : {}),
      spec: result.spec,
      tickets: result.tickets,
    });
  }

  approve(planId: string): PlanRecord {
    const plan = this.repository.getPlan(planId);
    if (plan.status !== "draft") throw new FactoryError({ code: "plan_not_draft", message: `Plan is ${plan.status}` });
    return this.repository.setPlanStatus(planId, "approved");
  }

  /** Publishes approved tickets into the holding column. It never authorizes Ready. */
  async publish(input: {
    planId: string;
    github: GitHubReader & GitHubWriter;
    labels?: string[];
    backlogStatus?: ProjectStatus;
  }): Promise<PublishedTicket[]> {
    const plan = this.repository.getPlan(input.planId);
    if (plan.status !== "approved") throw new FactoryError({ code: "plan_not_approved", message: `Plan is ${plan.status}` });
    const tickets = plan.tickets as Ticket[];
    const byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
    const order = this.topologicalOrder(tickets);
    const published = new Map<string, PublishedTicket>();
    const labels = input.labels ?? ["factory"];
    const backlogStatus = input.backlogStatus ?? PROJECT_STATUS.backlog;

    for (const ticketId of order) {
      const ticket = byId.get(ticketId)!;
      const blockerIssues = ticket.blocked_by.map((blocker) => published.get(blocker)!.issueNumber);
      const body = [
        ticket.what_to_build,
        "",
        "## Acceptance criteria",
        ...ticket.acceptance_criteria.map((criterion) => `- [ ] ${criterion}`),
        ...(ticket.preview_requirements?.length ? ["", "## Preview requirements", ...ticket.preview_requirements.map((item) => `- ${item}`)] : []),
        "",
        "## Blocked by",
        ...(blockerIssues.length ? blockerIssues.map((number) => `- #${number}`) : ["- None."]),
      ].join("\n");
      const workItemId = `ticket-${plan.id}-${ticket.id}`;
      if (!this.repository.database.prepare("SELECT 1 AS present FROM work_items WHERE id = ?").get(workItemId)) {
        this.repository.createDraftWorkItem({
          id: workItemId,
          projectId: plan.projectId,
          title: ticket.title,
          body: ticket.what_to_build,
          acceptanceCriteria: [...ticket.acceptance_criteria],
          planId: plan.id,
          blockedBy: ticket.blocked_by.map((blocker) => `ticket-${plan.id}-${blocker}`),
          ...(ticket.complexity ? { complexity: ticket.complexity } : {}),
        });
      }
      const issueNumber = Number(await runRemoteOperation(this.repository, {
        key: `plan:${plan.id}:${ticket.id}:create-issue`,
        type: "create_issue",
        payload: { title: ticket.title, body, labels },
        execute: (operation) => input.github.createIssue({ title: ticket.title, body, labels }, operation),
        reference: (issue) => String(issue.number),
      }));
      this.repository.attachIssue({ id: workItemId, issueNumber });
      await runRemoteOperation(this.repository, {
        key: `plan:${plan.id}:${ticket.id}:backlog`,
        type: "set_project_status",
        payload: { issueNumber, status: backlogStatus },
        execute: (operation) => input.github.setProjectStatus({ issueNumber, status: backlogStatus }, operation),
        reference: () => String(issueNumber),
      });
      published.set(ticket.id, { ticketId: ticket.id, workItemId, issueNumber });
    }
    this.repository.setPlanStatus(plan.id, "published");
    return order.map((ticketId) => published.get(ticketId)!);
  }
}
