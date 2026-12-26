import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { FactoryError } from "../errors/factory-error.js";
import { AgentRunner } from "../agents/runner.js";
import type { AgentProvider } from "../agents/provider.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { ReviewResult } from "../contracts/generated/review-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import { VerificationRunner, type VerificationCommand, type VerificationResult } from "../gates/verification.js";
import type { GitRepository } from "../git/git-repository.js";
import type { RunRepository } from "../persistence/runs.js";
import type { WorkRepository } from "../persistence/work.js";
import { SkillRegistry } from "../skills/registry.js";
import { VendoredSkillRegistry } from "../skills/vendored-registry.js";
import { buildTaskPackage } from "../tasks/task-package.js";
import { composeRolePrompt } from "../tasks/prompt.js";
import { assertWorktreeUntouched, recordArtifacts } from "../verification/guards.js";
import type { WorkflowService } from "../workflow/service.js";

/** Vendored skills used by the review role. */
export const REVIEW_SKILLS = [
  "mattpocock:code-review",
  "mattpocock:codebase-design",
  "ponytail:ponytail-review",
  "superpowers:verification-before-completion",
];

const REVIEW_CONSTRAINTS = [
  "Do not modify any file inside the worktree; write scratch files only in the scratch directory.",
  "Do not create commits, branches, tags or pushes; do not open pull requests; do not change project state.",
  "Do not fix what you review.",
  "Read the acceptance criteria and the raw diff before the builder's and QA's reports.",
  "Over-engineering findings never block on their own.",
];

export interface ReviewServiceOptions {
  registry?: SkillRegistry;
  vendored?: VendoredSkillRegistry;
}

export interface ReviewOutcome {
  status: "approved" | "changes_requested" | "unverified";
  target?: "building" | "qa";
  reasons: string[];
  findings: string[];
  review: AttemptResult;
  rerun?: VerificationResult;
}

export class ReviewService {
  private readonly registry: SkillRegistry;
  private readonly vendored: VendoredSkillRegistry;
  private readonly runner: AgentRunner;

  constructor(
    private readonly repository: RunRepository,
    private readonly work: WorkRepository,
    private readonly workflow: WorkflowService,
    private readonly git: GitRepository,
    options: ReviewServiceOptions = {},
  ) {
    this.registry = options.registry ?? SkillRegistry.load();
    this.vendored = options.vendored ?? VendoredSkillRegistry.load();
    this.runner = new AgentRunner(repository, { roleResultSchemas: { review: "review-result.schema.json" } });
  }

  /** Runs the independent review on the run HEAD and decides where the run goes next. */
  async executeReview(input: {
    runId: string;
    provider: AgentProvider;
    project: TaskEnvelope["project"];
    model?: string;
    maxSeconds?: number;
    privacyApproved?: boolean;
    rerun?: VerificationCommand[];
  }): Promise<ReviewOutcome> {
    const run = this.repository.getRun(input.runId);
    if (run.state !== "review") {
      throw new FactoryError({ code: "invalid_review_state", message: `Cannot review from ${run.state}` });
    }
    const headSha = run.headSha;
    if (!headSha) throw new FactoryError({ code: "head_missing", message: "Review requires a run HEAD" });
    const workItem = this.work.getWorkItem(run.workItemId);
    const worktreePath = this.git.worktreePathFor(run.id);
    const scratchPath = resolve(worktreePath, "..", `${run.id}-review`);
    await mkdir(scratchPath, { recursive: true });
    await assertWorktreeUntouched(this.git, worktreePath, headSha, "review_modified_branch");

    const priorFindings = this.repository.listOpenFindings(run.id).map((row) => ({
      id: String(row.id),
      owner: String(row.owner),
      class: String(row.class),
      severity: String(row.severity),
      location: String(row.location),
      description: String(row.description),
    }));
    const knownPriorIds = new Set(priorFindings.map((finding) => finding.id));

    const attemptId = `attempt-review-${randomUUID()}`;
    const prompt = composeRolePrompt({
      title: "Factory review task",
      internal: {
        id: "factory-review",
        version: this.registry.get("factory-review").version,
        prompt: this.registry.prompt("factory-review"),
      },
      vendored: REVIEW_SKILLS.map((id) => ({
        id,
        version: this.vendored.get(id).pinned_commit.slice(0, 12),
        prompt: this.vendored.prompt(id),
      })),
      constraints: REVIEW_CONSTRAINTS,
      outputContract: [
        "Return exactly one JSON object, without markdown or commentary.",
        "Top-level fields: schema_version (1), attempt_id, status, head_sha, summary, artifacts, checks, findings, uncertainties, remaining_work, result.",
        `attempt_id must be ${attemptId}.`,
        `head_sha must be ${headSha}.`,
        "result must contain hypotheses, prior_findings, findings, verification and conclusion.",
        `prior_findings must contain exactly one entry for each of these ids: ${[...knownPriorIds].join(", ") || "(none)"}.`,
        `Scratch directory: ${scratchPath}`,
      ].join("\n"),
      workItem: {
        issueNumber: workItem.githubIssueNumber,
        title: workItem.title,
        body: workItem.body,
        acceptanceCriteria: workItem.acceptanceCriteria,
      },
      context: [
        `Workspace (read and run only): ${worktreePath}`,
        `Reviewed HEAD: ${headSha}`,
        `Base SHA: ${run.baseSha}`,
        `Scratch directory for temporary files: ${scratchPath}`,
      ],
      resultSchemaFile: "review-result.schema.json",
    });

    const task: TaskEnvelope = {
      ...buildTaskPackage({
        run,
        workItem,
        taskId: `task-review-${randomUUID()}`,
        attemptId,
        role: "review",
        workspacePath: worktreePath,
        allowedTools: ["read", "write", "shell", "git_local"],
        contextPolicy: {
          allow_source: true,
          allow_diff: true,
          allow_builder_summary: false,
          allow_external_docs: true,
          allowed_paths: ["."],
        },
        project: input.project,
        constraints: { instructions: REVIEW_CONSTRAINTS },
        budget: { max_seconds: input.maxSeconds ?? 1800 },
      }),
      prompt: prompt.prompt,
      inputs: {
        skills: prompt.skills,
        scratch_path: scratchPath,
        base_sha: run.baseSha,
        head_sha: headSha,
        prior_findings: priorFindings,
      },
    };

    const attempt = await this.runner.execute({
      provider: input.provider,
      task,
      ...(input.model ? { model: input.model } : {}),
      skillVersions: { ...this.registry.versions(), ...this.vendored.versions(REVIEW_SKILLS) },
    });
    if (attempt.status !== "completed") {
      throw new FactoryError({
        code: "review_not_completed",
        message: `Review ended with status ${attempt.status}`,
        details: { status: attempt.status, failure: attempt.failure_reason ?? null },
      });
    }
    await assertWorktreeUntouched(this.git, worktreePath, headSha, "review_modified_branch");
    await recordArtifacts(this.repository, {
      runId: run.id,
      headSha,
      artifacts: attempt.artifacts,
      attemptId,
      privacyApproved: input.privacyApproved === true,
    });
    const result = attempt.result as unknown as ReviewResult;

    const reasons: string[] = [];
    const findings: string[] = [];
    const blockers: Array<{ owner: "build" | "qa"; id: string }> = [];
    const requestedFixes: Array<{ owner: "build" | "qa"; id: string }> = [];
    let unverified = false;
    const round = this.repository.nextReviewRound(run.id);
    const recordFinding = (finding: {
      owner: "build" | "qa";
      class: "Gap" | "Bug" | "Verification miss" | "Scope drift" | "Over-engineering";
      severity: "blocker" | "should_fix" | "nit";
      location: string;
      description: string;
      evidence: string[];
    }): string => {
      const id = `${run.id}-F${round}-${findings.length + 1}`;
      this.repository.recordFinding({ id, runId: run.id, reviewRound: round, introducedHeadSha: headSha, ...finding });
      findings.push(id);
      return id;
    };

    const assessments = new Map(result.prior_findings.map((entry) => [entry.id, entry]));
    for (const id of assessments.keys()) {
      if (!knownPriorIds.has(id)) {
        throw new FactoryError({ code: "review_unknown_prior_finding", message: `Review assessed an unknown prior finding: ${id}` });
      }
    }
    for (const prior of priorFindings) {
      const assessment = assessments.get(prior.id);
      if (!assessment) {
        unverified = true;
        reasons.push(`prior finding not assessed: ${prior.id}`);
        continue;
      }
      this.repository.updateFindingStatus({
        runId: run.id,
        id: prior.id,
        status: assessment.status,
        resolution: { detail: assessment.evidence.join("; "), head_sha: headSha, completed_at: new Date().toISOString() },
      });
      if (assessment.status === "not_fixed" && prior.severity === "blocker" && prior.class !== "Over-engineering") {
        blockers.push({ owner: prior.owner === "qa" ? "qa" : "build", id: prior.id });
        reasons.push(`prior finding not fixed: ${prior.id}`);
      }
      if (assessment.status === "not_fixed" && prior.owner !== "human" && prior.class !== "Over-engineering" && ["blocker", "should_fix"].includes(prior.severity)) {
        requestedFixes.push({ owner: prior.owner === "qa" ? "qa" : "build", id: prior.id });
      }
    }

    for (const finding of result.findings) {
      const blocking = finding.severity === "blocker" && finding.class !== "Over-engineering";
      if (finding.owner === "human") {
        if (blocking) {
          unverified = true;
          reasons.push(`human decision required: ${finding.description}`);
        }
        continue;
      }
      const owner: "build" | "qa" = finding.owner === "qa" ? "qa" : "build";
      const id = recordFinding({
        owner,
        class: finding.class,
        severity: finding.severity,
        location: finding.location,
        description: finding.description,
        evidence: finding.evidence,
      });
      if (blocking) {
        blockers.push({ owner, id });
        reasons.push(`blocking finding: ${finding.description}`);
      }
      if (finding.class !== "Over-engineering" && ["blocker", "should_fix"].includes(finding.severity)) {
        requestedFixes.push({ owner, id });
      }
    }

    for (const verification of result.verification) {
      if (verification.result === "failed") {
        const id = recordFinding({
          owner: "qa",
          class: "Verification miss",
          severity: "blocker",
          location: "verification",
          description: `Reviewer rerun failed: ${verification.command}`,
          evidence: [verification.evidence],
        });
        blockers.push({ owner: "qa", id });
        reasons.push(`reviewer rerun failed: ${verification.command}`);
      }
    }
    if (!input.rerun && result.verification.length === 0) {
      unverified = true;
      reasons.push("no verification was rerun");
    }

    let rerun: VerificationResult | undefined;
    if (input.rerun && input.rerun.length > 0) {
      const verifyPath = resolve(worktreePath, "..", `${run.id}-review-verify`);
      const detached = await this.git.createDetachedWorktree({ worktreePath: verifyPath, commitSha: headSha });
      try {
        rerun = await new VerificationRunner(resolve(worktreePath, "..", `${run.id}-review-artifacts`)).run({
          git: this.git,
          worktreePath: detached,
          runId: run.id,
          stage: "review",
          commands: input.rerun,
        });
      } finally {
        await this.git.removeWorktree(detached);
      }
      if (!rerun.passed) {
        const failure = rerun.results.find((entry) => !entry.passed)!;
        const id = recordFinding({
          owner: "qa",
          class: "Verification miss",
          severity: "blocker",
          location: "verification",
          description: `Core rerun failed: ${failure.command}`,
          evidence: [failure.logPath],
        });
        blockers.push({ owner: "qa", id });
        reasons.push(`core rerun failed: ${failure.command}`);
      }
    }

    const outcome: ReviewOutcome = { status: "approved", reasons, findings, review: attempt, ...(rerun ? { rerun } : {}) };
    const bounce = (target: "building" | "qa", ids: string[], reason: string): void => {
      const payload = { findings: ids };
      if (target === "building") this.workflow.bounceToBuild(run.id, { headSha, reason, payload });
      else this.workflow.bounceToQa(run.id, { headSha, reason, payload });
    };
    if (blockers.length > 0) {
      const target = blockers.some((blocker) => blocker.owner === "build") ? "building" : "qa";
      bounce(target, blockers.map((blocker) => blocker.id), "review blockers");
      return { ...outcome, status: "changes_requested", target };
    }
    if (unverified) {
      if (result.conclusion !== "approved") reasons.push(`reviewer conclusion: ${result.conclusion}`);
      return { ...outcome, status: "unverified" };
    }
    if (result.conclusion === "changes_requested" && requestedFixes.length > 0) {
      const target = requestedFixes.some((fix) => fix.owner === "build") ? "building" : "qa";
      const ids = [...new Set(requestedFixes.map((fix) => fix.id))];
      reasons.push(`reviewer requested changes: ${ids.join(", ")}`);
      bounce(target, ids, "review changes requested");
      return { ...outcome, status: "changes_requested", target };
    }
    if (result.conclusion !== "approved") {
      reasons.push(`reviewer conclusion: ${result.conclusion}`);
      return { ...outcome, status: "unverified" };
    }
    this.workflow.dispatch("REVIEW_PASSED", run.id, { headSha });
    return outcome;
  }
}
