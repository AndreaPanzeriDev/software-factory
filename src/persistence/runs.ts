import { FactoryError } from "../errors/factory-error.js";
import type { RunState, AttemptStatus } from "../workflow/states.js";
import type { FactoryDatabase } from "./database.js";
import { RemoteOperationRepository } from "./remote-operations.js";

export type { RemoteOperationRecord } from "./remote-operations.js";

export interface ProjectInput {
  id: string;
  name: string;
  repositoryOwner: string;
  repositoryName: string;
  repositoryRemote: string;
  githubProjectOwner: string;
  githubProjectNumber: number;
  config: unknown;
  configHash: string;
}

export interface WorkItemInput {
  id: string;
  projectId: string;
  githubIssueNumber: number | null;
  title: string;
  body: string;
  acceptanceCriteria: string[];
}

export interface CreateRunInput {
  id: string;
  workItemId: string;
  projectId: string;
  baseBranch: string;
  testBranch: string;
  baseSha: string;
  skillBundleVersion: string;
  policyVersion: string;
  configHash: string;
}

export interface RunRecord {
  id: string;
  workItemId: string;
  projectId: string;
  state: RunState;
  resumeState: RunState | null;
  baseBranch: string;
  testBranch: string;
  baseSha: string;
  headSha: string | null;
  activeAttemptId: string | null;
  skillBundleVersion: string;
  policyVersion: string;
  configHash: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  testMergeSha: string | null;
  masterPrNumber: number | null;
  masterPrUrl: string | null;
  mergeCommitSha: string | null;
  analysisCompleted: boolean;
  analysisBrief: string | null;
}

export interface AttemptInput {
  id: string;
  runId: string;
  role: string;
  ordinal: number;
  provider: string;
  model: string;
  skillVersions: Record<string, string>;
  input: unknown;
}

function now(): string {
  return new Date().toISOString();
}

function mapRun(row: Record<string, unknown>): RunRecord {
  return {
    id: String(row.id),
    workItemId: String(row.work_item_id),
    projectId: String(row.project_id),
    state: row.state as RunState,
    resumeState: row.resume_state ? row.resume_state as RunState : null,
    baseBranch: String(row.base_branch),
    testBranch: String(row.test_branch),
    baseSha: String(row.base_sha),
    headSha: row.head_sha ? String(row.head_sha) : null,
    activeAttemptId: row.active_attempt_id ? String(row.active_attempt_id) : null,
    skillBundleVersion: String(row.skill_bundle_version),
    policyVersion: String(row.policy_version),
    configHash: String(row.config_hash),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : null,
    testMergeSha: row.test_merge_sha ? String(row.test_merge_sha) : null,
    masterPrNumber: row.master_pr_number ? Number(row.master_pr_number) : null,
    masterPrUrl: row.master_pr_url ? String(row.master_pr_url) : null,
    mergeCommitSha: row.merge_commit_sha ? String(row.merge_commit_sha) : null,
    analysisCompleted: Number(row.analysis_completed ?? 0) === 1,
    analysisBrief: row.analysis_brief ? String(row.analysis_brief) : null,
  };
}

export class RunRepository extends RemoteOperationRepository {
  constructor(database: FactoryDatabase) {
    super(database);
  }

  createProject(input: ProjectInput): void {
    const timestamp = now();
    this.database.prepare(`INSERT INTO projects (
      id, name, repository_owner, repository_name, repository_remote,
      github_project_owner, github_project_number, config_json, config_hash, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.id, input.name, input.repositoryOwner, input.repositoryName, input.repositoryRemote,
      input.githubProjectOwner, input.githubProjectNumber, JSON.stringify(input.config), input.configHash,
      timestamp, timestamp,
    );
  }

  getProject(id: string): Record<string, unknown> | null {
    const row = this.database.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ?? null;
  }

  getWorkItemByIssue(projectId: string, issueNumber: number): Record<string, unknown> | null {
    const row = this.database.prepare("SELECT * FROM work_items WHERE project_id = ? AND github_issue_number = ?")
      .get(projectId, issueNumber) as Record<string, unknown> | undefined;
    return row ?? null;
  }

  createWorkItem(input: WorkItemInput): void {
    const timestamp = now();
    this.database.prepare(`INSERT INTO work_items (
      id, project_id, github_issue_number, title, body, acceptance_criteria_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.id, input.projectId, input.githubIssueNumber, input.title, input.body,
      JSON.stringify(input.acceptanceCriteria), timestamp, timestamp,
    );
  }

  createRun(input: CreateRunInput): RunRecord {
    const timestamp = now();
    this.database.transaction(() => {
      this.database.prepare(`INSERT INTO runs (
        id, work_item_id, project_id, state, base_branch, test_branch, base_sha,
        skill_bundle_version, policy_version, config_hash, created_at, updated_at
      ) VALUES (?, ?, ?, 'preflight', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        input.id, input.workItemId, input.projectId, input.baseBranch, input.testBranch,
        input.baseSha, input.skillBundleVersion, input.policyVersion, input.configHash,
        timestamp, timestamp,
      );
      this.appendEvent(input.id, "RUN_CREATED", "preflight", { baseSha: input.baseSha }, timestamp);
    })();
    return this.getRun(input.id);
  }

  getRun(id: string): RunRecord {
    const row = this.database.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new FactoryError({ code: "run_not_found", message: `Run not found: ${id}` });
    return mapRun(row);
  }

  getActiveRun(workItemId: string): RunRecord | null {
    const row = this.database.prepare("SELECT * FROM runs WHERE work_item_id = ? AND completed_at IS NULL").get(workItemId) as Record<string, unknown> | undefined;
    return row ? mapRun(row) : null;
  }

  transitionRun(input: {
    runId: string;
    expectedState: RunState;
    eventType: string;
    toState: RunState;
    resumeState?: RunState | null;
    headSha?: string;
    testMergeSha?: string;
    masterPrNumber?: number;
    masterPrUrl?: string;
    mergeCommitSha?: string;
    payload?: unknown;
  }): RunRecord {
    const timestamp = now();
    const terminal = ["done", "cancelled", "failed"].includes(input.toState);
    this.database.transaction(() => {
      if (input.headSha && !/^[a-f0-9]{40}$/.test(input.headSha)) {
        throw new FactoryError({ code: "invalid_head_sha", message: "Invalid HEAD SHA" });
      }
      const result = this.database.prepare(`UPDATE runs SET
        state = ?, resume_state = ?, head_sha = COALESCE(?, head_sha),
        test_merge_sha = COALESCE(?, test_merge_sha), master_pr_number = COALESCE(?, master_pr_number),
        master_pr_url = COALESCE(?, master_pr_url), merge_commit_sha = COALESCE(?, merge_commit_sha),
        updated_at = ?, completed_at = ?
        WHERE id = ? AND state = ?`).run(
        input.toState,
        input.resumeState ?? null,
        input.headSha ?? null,
        input.testMergeSha ?? null,
        input.masterPrNumber ?? null,
        input.masterPrUrl ?? null,
        input.mergeCommitSha ?? null,
        timestamp,
        terminal ? timestamp : null,
        input.runId,
        input.expectedState,
      );
      if (result.changes !== 1) {
        throw new FactoryError({
          code: "run_state_conflict",
          message: `Run ${input.runId} is not in expected state ${input.expectedState}`,
        });
      }
      this.appendEvent(input.runId, input.eventType, input.toState, {
        ...(typeof input.payload === "object" && input.payload !== null ? input.payload : {}),
        ...(input.testMergeSha ? { testMergeSha: input.testMergeSha } : {}),
        ...(input.masterPrNumber ? { masterPrNumber: input.masterPrNumber, masterPrUrl: input.masterPrUrl } : {}),
        ...(input.mergeCommitSha ? { mergeCommitSha: input.mergeCommitSha } : {}),
      }, timestamp, input.expectedState);
    })();
    return this.getRun(input.runId);
  }

  createAttempt(input: AttemptInput): void {
    this.database.prepare(`INSERT INTO attempts (
      id, run_id, role, ordinal, provider, model, skill_versions_json, status, input_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`).run(
      input.id, input.runId, input.role, input.ordinal, input.provider, input.model,
      JSON.stringify(input.skillVersions), JSON.stringify(input.input), now(),
    );
  }

  deleteQueuedAttempt(attemptId: string): void {
    this.database.prepare("DELETE FROM attempts WHERE id = ? AND status = 'queued'").run(attemptId);
  }

  /**
   * Clears execution leftovers after a Core process was interrupted. Callers must
   * hold the exclusive Core lock, so no other process can own a running attempt.
   */
  recoverInterruptedAttempts(timestamp = now()): { attempts: number; projectAttempts: number; runs: number } {
    return this.database.transaction(() => {
      const attempts = this.database.prepare(`UPDATE attempts
        SET status = 'failed', error_code = 'interrupted_process_exit', ended_at = ?
        WHERE status IN ('running', 'queued')`).run(timestamp);
      const projectAttempts = this.database.prepare(`UPDATE project_attempts
        SET status = 'failed', error_code = 'interrupted_process_exit', ended_at = ?
        WHERE status IN ('running', 'queued')`).run(timestamp);
      const runs = this.database.prepare(`UPDATE runs
        SET active_attempt_id = NULL, updated_at = ?
        WHERE active_attempt_id IS NOT NULL`).run(timestamp);
      return {
        attempts: Number(attempts.changes),
        projectAttempts: Number(projectAttempts.changes),
        runs: Number(runs.changes),
      };
    })();
  }

  startAttempt(runId: string, attemptId: string): void {
    const timestamp = now();
    this.database.transaction(() => {
      if (this.getRun(runId).activeAttemptId) {
        throw new FactoryError({ code: "attempt_already_active", message: `Run ${runId} already has an active attempt` });
      }
      const result = this.database.prepare("UPDATE attempts SET status = 'running', started_at = ? WHERE id = ? AND run_id = ? AND status = 'queued'")
        .run(timestamp, attemptId, runId);
      if (result.changes !== 1) throw new FactoryError({ code: "attempt_state_conflict", message: `Attempt cannot start: ${attemptId}` });
      this.database.prepare("UPDATE runs SET active_attempt_id = ?, updated_at = ? WHERE id = ?")
        .run(attemptId, timestamp, runId);
    })();
  }

  completeAttempt(input: {
    runId: string;
    attemptId: string;
    status: Extract<AttemptStatus, "succeeded" | "failed" | "cancelled" | "timed_out">;
    output?: unknown;
    errorCode?: string;
  }): void {
    const timestamp = now();
    this.database.transaction(() => {
      const result = this.database.prepare(`UPDATE attempts SET status = ?, output_json = ?, error_code = ?, ended_at = ?
        WHERE id = ? AND run_id = ? AND status = 'running'`).run(
        input.status,
        input.output === undefined ? null : JSON.stringify(input.output),
        input.errorCode ?? null,
        timestamp,
        input.attemptId,
        input.runId,
      );
      if (result.changes !== 1) throw new FactoryError({ code: "attempt_state_conflict", message: `Attempt cannot complete: ${input.attemptId}` });
      this.database.prepare("UPDATE runs SET active_attempt_id = NULL, updated_at = ? WHERE id = ? AND active_attempt_id = ?")
        .run(timestamp, input.runId, input.attemptId);
    })();
  }

  recordApproval(input: {
    id: string;
    runId: string;
    kind: "local" | "test" | "master";
    headSha: string;
    actorId: string;
    actorType: "user" | "github";
    decision: "approved" | "rejected" | "cancelled";
    feedback?: string;
  }): void {
    const run = this.getRun(input.runId);
    if (run.headSha !== input.headSha) {
      throw new FactoryError({
        code: "approval_head_mismatch",
        message: "Approval HEAD does not match the current run HEAD",
      });
    }
    if (input.kind === "local" && run.state !== "local_approval") {
      throw new FactoryError({ code: "invalid_approval_state", message: "Local approval is only valid in local_approval" });
    }
    if (input.kind === "master" && run.state !== "awaiting_master_merge") {
      throw new FactoryError({ code: "invalid_approval_state", message: "Master approval is only valid while awaiting merge" });
    }
    this.database.prepare(`INSERT INTO approvals (
      id, run_id, kind, head_sha, actor_id, actor_type, decision, feedback, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.id, input.runId, input.kind, input.headSha, input.actorId, input.actorType,
      input.decision, input.feedback ?? null, now(),
    );
  }

  recordEvidence(input: {
    id: string;
    runId: string;
    attemptId?: string;
    type: string;
    uri: string;
    sha256: string;
    headSha: string;
    mediaType: string;
    privacy: "local" | "review_required" | "publishable";
    metadata: unknown;
  }): void {
    const run = this.getRun(input.runId);
    if (run.headSha !== input.headSha) {
      throw new FactoryError({ code: "evidence_head_mismatch", message: "Evidence HEAD does not match the run HEAD" });
    }
    if (!/^[a-f0-9]{64}$/.test(input.sha256)) {
      throw new FactoryError({ code: "invalid_evidence_hash", message: "Evidence requires a valid SHA-256 content hash" });
    }
    this.database.prepare(`INSERT INTO evidence (
      id, run_id, attempt_id, type, uri, sha256, head_sha, media_type, privacy, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.id, input.runId, input.attemptId ?? null, input.type, input.uri, input.sha256,
      input.headSha, input.mediaType, input.privacy, JSON.stringify(input.metadata), now(),
    );
  }

  hasEvidence(id: string): boolean {
    return this.database.prepare("SELECT 1 AS present FROM evidence WHERE id = ?").get(id) !== undefined;
  }

  getEvidence(id: string): {
    id: string;
    runId: string;
    type: string;
    uri: string;
    sha256: string;
    headSha: string;
    mediaType: string;
    privacy: string;
    metadata: unknown;
  } | null {
    const row = this.database.prepare("SELECT * FROM evidence WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      runId: String(row.run_id),
      type: String(row.type),
      uri: String(row.uri),
      sha256: String(row.sha256),
      headSha: String(row.head_sha),
      mediaType: String(row.media_type),
      privacy: String(row.privacy),
      metadata: JSON.parse(String(row.metadata_json)) as unknown,
    };
  }

  recordFinding(input: {
    id: string;
    runId: string;
    reviewRound: number;
    owner: "build" | "qa" | "review" | "docs_user" | "docs_technical" | "human";
    class: "Gap" | "Bug" | "Verification miss" | "Scope drift" | "Over-engineering";
    severity: "blocker" | "should_fix" | "nit";
    location: string;
    description: string;
    evidence: unknown[];
    introducedHeadSha: string;
  }): void {
    const timestamp = now();
    this.database.prepare(`INSERT INTO findings (
      id, run_id, review_round, owner, class, severity, location, description,
      evidence_json, introduced_head_sha, status, resolution_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?)`).run(
      input.id, input.runId, input.reviewRound, input.owner, input.class, input.severity,
      input.location, input.description, JSON.stringify(input.evidence), input.introducedHeadSha,
      timestamp, timestamp,
    );
  }

  listFindings(runId: string): Array<Record<string, unknown>> {
    return this.database.prepare("SELECT * FROM findings WHERE run_id = ? ORDER BY review_round, id").all(runId) as Array<Record<string, unknown>>;
  }

  nextReviewRound(runId: string): number {
    const row = this.database.prepare("SELECT COALESCE(MAX(review_round), 0) + 1 AS next FROM findings WHERE run_id = ?").get(runId) as { next: number };
    return row.next;
  }

  listOpenFindings(runId: string): Array<Record<string, unknown>> {
    return this.database.prepare("SELECT * FROM findings WHERE run_id = ? AND status = 'open' ORDER BY review_round, id").all(runId) as Array<Record<string, unknown>>;
  }

  updateFindingStatus(input: {
    runId: string;
    id: string;
    status: "fixed" | "not_fixed" | "no_longer_applies";
    resolution: { detail: string; head_sha: string; completed_at: string };
  }): void {
    const result = this.database.prepare(`UPDATE findings SET status = ?, resolution_json = ?, updated_at = ?
      WHERE run_id = ? AND id = ? AND status = 'open'`).run(
      input.status, JSON.stringify(input.resolution), now(), input.runId, input.id,
    );
    if (result.changes !== 1) {
      throw new FactoryError({ code: "finding_state_conflict", message: `Finding ${input.id} is not open` });
    }
  }

  /** Marks the pre-build analysis lane complete without changing the run state. */
  completeAnalysis(runId: string, brief: string): RunRecord {
    const timestamp = now();
    const result = this.database.prepare(`UPDATE runs SET analysis_completed = 1, analysis_brief = ?, updated_at = ?
      WHERE id = ? AND state = 'building'`).run(brief, timestamp, runId);
    if (result.changes !== 1) {
      throw new FactoryError({ code: "invalid_analysis_state", message: `Run ${runId} is not in building` });
    }
    this.appendEvent(runId, "ANALYSIS_COMPLETED", "building", { brief }, timestamp, "building");
    return this.getRun(runId);
  }

  appendEvent(runId: string, eventType: string, toState: RunState, payload: unknown, timestamp = now(), fromState?: RunState): void {
    this.database.prepare("INSERT INTO run_events (run_id, event_type, from_state, to_state, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(runId, eventType, fromState ?? null, toState, JSON.stringify(payload), timestamp);
  }

  listEvents(runId: string): Array<Record<string, unknown>> {
    return this.database.prepare("SELECT * FROM run_events WHERE run_id = ? ORDER BY id").all(runId) as Array<Record<string, unknown>>;
  }
}
