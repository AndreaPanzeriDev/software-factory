import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { FactoryError } from "../errors/factory-error.js";
import type { AgentProvider } from "../agents/provider.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { DocsReviewResult } from "../contracts/generated/docs-review-result.js";
import type { FeatureMap } from "../contracts/generated/feature-map.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { TechnicalDocResult } from "../contracts/generated/technical-doc-result.js";
import type { UserDocResult } from "../contracts/generated/user-doc-result.js";
import { SchemaValidator } from "../contracts/schema-validator.js";
import type { GitRepository } from "../git/git-repository.js";
import { SkillRegistry } from "../skills/registry.js";
import { composeRolePrompt } from "../tasks/prompt.js";
import { assertWorktreeUntouched } from "../verification/guards.js";
import { assertScreenshot } from "./screenshot-guard.js";

export interface DocumentationPaths {
  user: string;
  technical: string;
  assets: string;
  featureMap: string;
}

const ROLE_RESULT_SCHEMAS = {
  docs_user: "user-doc-result.schema.json",
  docs_technical: "technical-doc-result.schema.json",
  docs_review: "docs-review-result.schema.json",
} as const;

/**
 * The exact shape of `feature-map.schema.json`. A role that is only told to "update the
 * feature map" invents a plausible shape and the Core rejects it, so the contract travels
 * with the prompt.
 */
export function FEATURE_MAP_CONTRACT(path: string): string[] {  return [
    `The file ${path} must be one JSON object with this exact shape, and no other field:`,
    '{ "version": 1, "features": [{ "id": "orders-export", "title": "Orders export", "user_doc": "docs/user/orders-export.md", "technical_doc": "docs/technical/orders-export.md", "status": "documented" }] }',
    "Rules: the top-level key is `version` (the number 1), never `schema_version`; every entry needs `id`, `title`, `user_doc` and `technical_doc`; `status` is optional and is either \"documented\" or \"partial\"; `id` is lowercase with digits and dashes; `user_doc` and `technical_doc` are the repository paths of the two documents; components, apis, data, tests and sources do not belong in this file — they stay in your `result.mappings`.",
  ];
}

export interface DocumentationContext {
  runId: string;
  baseSha: string;
  headSha: string;
  worktreePath: string;
  previewUrl: string;
  project: TaskEnvelope["project"];
  workItem: TaskEnvelope["work_item"];
}

export interface DocumentationRunner {
  execute(input: {
    provider: AgentProvider;
    task: TaskEnvelope;
    model?: string;
    skillVersions: Record<string, string>;
  }): Promise<AttemptResult>;
}

export interface ScreenshotRecord {
  path: string;
  featureId: string;
  description: string;
  bytes: number;
  format: "png" | "jpeg" | "webp";
  sha256: string;
  headSha: string;
}

export interface DocumentationResult {
  status: "approved" | "changes_requested" | "unverified";
  headSha: string;
  rounds: number;
  changedPaths: string[];
  documents: string[];
  screenshots: ScreenshotRecord[];
  coverage: { required: string[]; covered: string[]; missing: string[] };
  reasons: string[];
}

export interface DocumentationPipelineOptions {
  runner: DocumentationRunner;
  providers: { user: AgentProvider; technical: AgentProvider; review: AgentProvider };
  model?: string;
  maxRounds?: number;
  maxSeconds?: number;
  screenshotMaxBytes?: number;
  registry?: SkillRegistry;
  validator?: SchemaValidator;
  onScreenshot?: (record: ScreenshotRecord) => void;
  commit(paths: string[]): Promise<string>;
  /**
   * Removes what a failed round wrote, so the next attempt starts from a clean worktree
   * instead of being stranded. Never called when the worktree was already dirty.
   */
  discard?: () => Promise<void>;
}

function under(root: string, file: string): boolean {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return file === root || file.startsWith(prefix);
}

/** Runs the documentation roles, lets the caller commit the result, then reviews it. */
export class DocumentationPipeline {
  private readonly registry: SkillRegistry;
  private validator: SchemaValidator | undefined;

  constructor(
    private readonly git: GitRepository,
    private readonly paths: DocumentationPaths,
    private readonly options: DocumentationPipelineOptions,
  ) {
    this.registry = options.registry ?? SkillRegistry.load();
    this.validator = options.validator;
  }

  async execute(context: DocumentationContext): Promise<DocumentationResult> {
    try {
      return await this.executeRounds(context);
    } catch (error) {
      // A round that fails must not strand the run: what the roles wrote is discarded so the
      // next attempt starts clean. A worktree that was already dirty is never touched.
      const preExistingDirt = error instanceof FactoryError && error.code === "docs_uncommitted_changes";
      if (!preExistingDirt && this.options.discard) {
        try {
          await this.options.discard();
        } catch {
          // the original failure is the one that matters
        }
      }
      throw error;
    }
  }

  private async executeRounds(context: DocumentationContext): Promise<DocumentationResult> {
    const maxRounds = this.options.maxRounds ?? 2;
    let head = context.headSha;
    const screenshots: ScreenshotRecord[] = [];
    const reasons: string[] = [];
    let changedPaths: string[] = [];
    let coverage: DocumentationResult["coverage"] = { required: [], covered: [], missing: [] };

    for (let round = 1; round <= maxRounds; round += 1) {
      const dirty = await this.git.changedPaths(context.worktreePath);
      if (dirty.length > 0) {
        throw new FactoryError({
          code: "docs_uncommitted_changes",
          message: "The worktree must be clean before the documentation roles start",
          details: { changedPaths: dirty },
        });
      }

      const user = await this.role("docs_user", context, head, {
        allowedTools: ["browser", "read", "write"],
        contextPolicy: {
          allow_source: false,
          allow_diff: false,
          allow_builder_summary: false,
          allow_external_docs: false,
          allowed_paths: [this.paths.user, this.paths.assets],
        },
        constraints: [
          `Write user documents only under ${this.paths.user}/ and screenshots only under ${this.paths.assets}/.`,
          "Do not read source code, the diff or any build report.",
          "Capture a screenshot for each documented step; use the test account only.",
          "Never include personal data, credentials or secrets in documents or images.",
          "Stop every server, browser or background process you start before returning; do not leave background jobs running.",
        ],
      });
      const userResult = user.result as unknown as UserDocResult;
      this.assertWithin(await this.git.changedPaths(context.worktreePath), [this.paths.user, this.paths.assets], "docs_user");
      for (const document of userResult.documents) {
        if (!under(this.paths.user, document.path)) {
          throw new FactoryError({ code: "docs_unexpected_path", message: `User document outside the user path: ${document.path}` });
        }
      }
      const roundScreenshots: ScreenshotRecord[] = [];
      for (const shot of userResult.screenshots) {
        const checked = await assertScreenshot(context.worktreePath, shot.path, {
          assetsPath: this.paths.assets,
          ...(this.options.screenshotMaxBytes ? { maxBytes: this.options.screenshotMaxBytes } : {}),
        });
        const record: ScreenshotRecord = {
          path: shot.path,
          featureId: shot.feature_id,
          description: shot.description,
          bytes: checked.bytes,
          format: checked.format,
          sha256: createHash("sha256").update(await readFile(checked.absolutePath)).digest("hex"),
          headSha: head,
        };
        roundScreenshots.push(record);
      }

      const technical = await this.role("docs_technical", context, head, {
        allowedTools: ["read", "write"],
        contextPolicy: {
          allow_source: true,
          allow_diff: true,
          allow_builder_summary: false,
          allow_external_docs: true,
          allowed_paths: [this.paths.technical, this.paths.featureMap],
        },
        constraints: [
          `Write technical documents only under ${this.paths.technical}/ and the feature map only at ${this.paths.featureMap}.`,
          "Do not modify the user documentation; record a discrepancy instead.",
          "Cite file:line for every component, endpoint, data store and test you name.",
        ],
        inputs: { user_documents: userResult.documents, observed: userResult.observed },
        extraContract: FEATURE_MAP_CONTRACT(this.paths.featureMap),
      });
      const technicalResult = technical.result as unknown as TechnicalDocResult;
      const allowed = [this.paths.user, this.paths.assets, this.paths.technical, this.paths.featureMap];
      changedPaths = await this.git.changedPaths(context.worktreePath);
      this.assertWithin(changedPaths, allowed, "docs_technical");

      const mapFeatures = await this.readFeatureMap(context.worktreePath);
      if (changedPaths.length > 0) {
        head = await this.options.commit(changedPaths);
      }
      screenshots.length = 0;
      screenshots.push(...roundScreenshots);

      const required = new Set<string>([
        ...mapFeatures.map((feature) => feature.id),
        ...userResult.observed.map((entry) => entry.feature_id),
        ...(userResult.proposed_features ?? []).map((feature) => feature.id),
      ]);
      const userCovered = new Set(userResult.documents.map((document) => document.feature_id));
      const technicalCovered = new Set(technicalResult.mappings.map((mapping) => mapping.feature_id));
      const covered = [...required].filter((id) => userCovered.has(id) && technicalCovered.has(id)).sort();
      coverage = {
        required: [...required].sort(),
        covered,
        missing: [...required].filter((id) => !userCovered.has(id) || !technicalCovered.has(id)).sort(),
      };

      const review = await this.role("docs_review", context, head, {
        allowedTools: ["read", "browser"],
        contextPolicy: {
          allow_source: true,
          allow_diff: true,
          allow_builder_summary: false,
          allow_external_docs: false,
          allowed_paths: ["."],
        },
        constraints: [
          "Read-only: do not edit any file.",
          "Check coverage, traceability between the two manuals, agreement with the code and safe screenshots.",
        ],
        inputs: { coverage },
      });
      await assertWorktreeUntouched(this.git, context.worktreePath, head, "docs_review_modified_branch");
      const reviewResult = review.result as unknown as DocsReviewResult;
      const blockers = reviewResult.findings.filter((finding) => finding.severity === "blocker" && finding.class !== "Over-engineering");

      reasons.length = 0;
      if (coverage.missing.length > 0) reasons.push(`features without both documents: ${coverage.missing.join(", ")}`);
      for (const blocker of blockers) reasons.push(`blocking review finding: ${blocker.description}`);
      const discrepancies = technicalResult.discrepancies ?? [];
      if (discrepancies.length > 0) reasons.push(`discrepancies: ${discrepancies.join("; ")}`);
      if (userResult.unverified?.length) reasons.push(`unverified areas: ${userResult.unverified.join("; ")}`);

      for (const record of roundScreenshots) {
        await this.options.onScreenshot?.({ ...record, headSha: head });
      }

      if (coverage.missing.length > 0 || blockers.length > 0) {
        if (round < maxRounds) continue;
        return { status: "changes_requested", headSha: head, rounds: round, changedPaths, documents: userResult.documents.map((document) => document.path), screenshots, coverage, reasons };
      }
      if (reviewResult.verdict === "approved") {
        return { status: "approved", headSha: head, rounds: round, changedPaths, documents: userResult.documents.map((document) => document.path), screenshots, coverage, reasons };
      }
      return { status: "unverified", headSha: head, rounds: round, changedPaths, documents: userResult.documents.map((document) => document.path), screenshots, coverage, reasons: [...reasons, `reviewer verdict: ${reviewResult.verdict}`] };
    }
    throw new FactoryError({ code: "documentation_not_finished", message: "Documentation did not finish" });
  }

  private assertWithin(paths: string[], allowedRoots: string[], role: string): void {
    const offending = paths.filter((path) => !allowedRoots.some((root) => under(root, path)));
    if (offending.length > 0) {
      throw new FactoryError({
        code: "docs_unexpected_path",
        message: `${role} wrote outside the documentation paths`,
        details: { role, offending, allowed: allowedRoots },
      });
    }
  }

  private async readFeatureMap(worktreePath: string): Promise<FeatureMap["features"]> {
    let content: string;
    try {
      content = await readFile(resolve(worktreePath, this.paths.featureMap), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    this.validator ??= await SchemaValidator.create();
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      throw new FactoryError({ code: "docs_feature_map_invalid", message: "The feature map is not valid JSON", cause: error });
    }
    try {
      return this.validator.validate<FeatureMap>("feature-map.schema.json", parsed).features;
    } catch (error) {
      throw new FactoryError({
        code: "docs_feature_map_invalid",
        message: "The feature map does not satisfy its schema",
        ...(error instanceof FactoryError && error.details ? { details: error.details } : {}),
        cause: error,
      });
    }
  }

  private async role(
    role: "docs_user" | "docs_technical" | "docs_review",
    context: DocumentationContext,
    head: string,
    input: {
      allowedTools: TaskEnvelope["allowed_tools"];
      contextPolicy: TaskEnvelope["context_policy"];
      constraints: string[];
      inputs?: Record<string, unknown>;
      /** Extra output rules for the role, such as the exact shape of a file it must write. */
      extraContract?: string[];
    },
  ): Promise<AttemptResult> {
    const attemptId = `attempt-${role}-${randomUUID()}`;
    const prompt = composeRolePrompt({
      title: `Factory ${role.replace(/_/g, " ")} task`,
      internal: { id: `factory-${role.replace(/_/g, "-")}`, version: this.registry.get(`factory-${role.replace(/_/g, "-")}`).version, prompt: this.registry.prompt(`factory-${role.replace(/_/g, "-")}`) },
      vendored: [],
      constraints: input.constraints,
      outputContract: [
        "Return exactly one JSON object, without markdown or commentary.",
        "Top-level fields: schema_version (1), attempt_id, status, head_sha, summary, artifacts, checks, findings, uncertainties, remaining_work, result.",
        `attempt_id must be ${attemptId}.`,
        `head_sha must be ${head}.`,
        `Preview URL: ${context.previewUrl}`,
        `User documents: ${this.paths.user}/ · Technical documents: ${this.paths.technical}/ · Assets: ${this.paths.assets}/ · Feature map: ${this.paths.featureMap}`,
        `result must follow the ${role} contract.`,
        ...(input.extraContract ?? []),
      ].join("\n"),
      workItem: {
        issueNumber: context.workItem.github_issue_number,
        title: context.workItem.title,
        body: context.workItem.body,
        acceptanceCriteria: context.workItem.acceptance_criteria,
      },
      context: [
        `Workspace: ${context.worktreePath}`,
        `Documented HEAD: ${head}`,
        `Preview URL: ${context.previewUrl}`,
      ],
      resultSchemaFile: ROLE_RESULT_SCHEMAS[role],
    });
    const task: TaskEnvelope = {
      schema_version: 1,
      task_id: `task-${role}-${randomUUID()}`,
      run_id: context.runId,
      attempt_id: attemptId,
      role,
      project: context.project,
      work_item: context.workItem,
      base_sha: context.baseSha,
      workspace_path: context.worktreePath,
      allowed_tools: input.allowedTools,
      context_policy: input.contextPolicy,
      constraints: { instructions: input.constraints },
      inputs: { preview_url: context.previewUrl, head_sha: head, ...(input.inputs ?? {}) },
      budget: { max_seconds: this.options.maxSeconds ?? 1800 },
      prompt: prompt.prompt,
    };
    const attempt = await this.options.runner.execute({
      provider: this.options.providers[role === "docs_user" ? "user" : role === "docs_technical" ? "technical" : "review"],
      task,
      ...(this.options.model ? { model: this.options.model } : {}),
      skillVersions: this.registry.versions(),
    });
    if (attempt.status !== "completed") {
      throw new FactoryError({
        code: `${role}_not_completed`,
        message: `${role} ended with status ${attempt.status}`,
        details: { status: attempt.status, failure: attempt.failure_reason ?? null },
      });
    }
    return attempt;
  }
}
