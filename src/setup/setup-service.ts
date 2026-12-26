import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DEFAULT_PROJECT_CONFIG } from "../config/defaults.js";
import { resolveProjectConfiguration, type ResolvedProjectConfig } from "../config/load.js";
import { createEnvironment } from "../environments/registry.js";
import { FactoryError } from "../errors/factory-error.js";
import type { StatusColumns } from "../projects/project-status.js";

export interface SetupAnswers {
  id: string;
  name: string;
  repository: string;
  githubProject: number;
  githubProjectOwner?: string;
  statusColumns?: StatusColumns;
  production?: string;
  test?: string;
  testPullRequest?: boolean;
  testAutoMerge?: boolean;
  preview?: {
    adapter: "manual" | "existing_command" | "docker_compose" | "kubernetes" | "storybook";
    url?: string;
    healthPath?: string;
    command?: string[];
    service?: string;
    composeFile?: string;
    context?: string;
    namespace?: string;
    upCommand?: string[];
    downCommand?: string[];
    reuseRunning?: boolean;
    startIfNeeded?: boolean;
  };
  documentation?: {
    language?: string;
    userPath?: string;
    technicalPath?: string;
    assetsPath?: string;
    featureMap?: string;
    screenshotsPrivacy?: "local" | "review_required" | "publishable";
  };
  verification?: Array<{ id?: string; command: string; timeoutSeconds?: number }>;
  defaultProfile?: string;
  roles?: Record<string, { profile: string; independent_from?: string[] }>;
  repositoryRemote?: string;
}

export interface SetupResult {
  path: string;
  backup?: string;
  configHash: string;
  config: ResolvedProjectConfig;
}

function previewConfig(answers: NonNullable<SetupAnswers["preview"]>): Record<string, unknown> {
  switch (answers.adapter) {
    case "manual":
      return {};
    case "existing_command":
    case "storybook":
      return { command: answers.command ?? [], ...(answers.url ? {} : {}) };
    case "docker_compose":
      return {
        service: answers.service ?? "",
        ...(answers.composeFile ? { compose_file: answers.composeFile } : {}),
      };
    case "kubernetes":
      return {
        context: answers.context ?? "",
        namespace: answers.namespace ?? "",
        up_command: answers.upCommand ?? [],
        ...(answers.downCommand ? { down_command: answers.downCommand } : {}),
      };
  }
}

/** Validates the answers, backs up any existing configuration and writes `.factory/project.json`. */
export async function writeProjectConfiguration(projectRoot: string, answers: SetupAnswers): Promise<SetupResult> {
  const [owner, name] = answers.repository.split("/");
  if (!owner || !name || answers.repository.split("/").length !== 2) {
    throw new FactoryError({ code: "invalid_repository", message: "Repository must use owner/name" });
  }
  const preview = answers.preview ?? { adapter: "manual" as const };
  const documentation = answers.documentation ?? {};
  const verification = answers.verification ?? [];
  const projectOwner = answers.githubProjectOwner ?? owner;
  let preservedStatusColumns = answers.statusColumns;
  if (!preservedStatusColumns) {
    try {
      const existing = JSON.parse(await readFile(resolve(projectRoot, ".factory/project.json"), "utf8")) as {
        project?: { github_project?: { owner?: string; number?: number; status_columns?: StatusColumns } };
      };
      const previous = existing.project?.github_project;
      if (previous?.status_columns && previous.owner === projectOwner && previous.number === answers.githubProject) {
        preservedStatusColumns = previous.status_columns;
      }
    } catch {
      // A missing or unreadable previous file is backed up later; it contributes no mapping.
    }
  }
  const projectValue = {
    schema_version: 1,
    project: {
      id: answers.id,
      name: answers.name,
      repository: { owner, name, remote: answers.repositoryRemote ?? `https://github.com/${owner}/${name}` },
      github_project: {
        owner: projectOwner,
        number: answers.githubProject,
        ...(preservedStatusColumns ? { status_columns: preservedStatusColumns } : {}),
      },
    },
    branches: {
      production: answers.production ?? DEFAULT_PROJECT_CONFIG.branches.production,
      test: answers.test ?? DEFAULT_PROJECT_CONFIG.branches.test,
      feature_prefix: DEFAULT_PROJECT_CONFIG.branches.feature_prefix,
    },
    test_integration: {
      mode: answers.testPullRequest === false ? "direct_merge" : "pull_request",
      merge_method: DEFAULT_PROJECT_CONFIG.test_integration.merge_method,
      auto_merge: answers.testAutoMerge !== false,
    },
    verification: {
      commands: verification.map((command, index) => ({
        id: command.id ?? `check-${index + 1}`,
        command: command.command,
        stages: ["test_verification", "master_pr"],
        timeout_seconds: command.timeoutSeconds ?? 600,
      })),
    },
    preview: {
      adapter: preview.adapter,
      reuse_running: preview.reuseRunning ?? true,
      start_if_needed: preview.startIfNeeded ?? false,
      stop_policy: DEFAULT_PROJECT_CONFIG.preview.stop_policy,
      url: preview.url ?? DEFAULT_PROJECT_CONFIG.preview.url,
      healthcheck: { ...DEFAULT_PROJECT_CONFIG.preview.healthcheck, path: preview.healthPath ?? DEFAULT_PROJECT_CONFIG.preview.healthcheck.path },
      config: previewConfig(preview),
    },
    documentation: {
      language: documentation.language ?? DEFAULT_PROJECT_CONFIG.documentation.language,
      user_path: documentation.userPath ?? DEFAULT_PROJECT_CONFIG.documentation.user_path,
      technical_path: documentation.technicalPath ?? DEFAULT_PROJECT_CONFIG.documentation.technical_path,
      assets_path: documentation.assetsPath ?? DEFAULT_PROJECT_CONFIG.documentation.assets_path,
      feature_map: documentation.featureMap ?? DEFAULT_PROJECT_CONFIG.documentation.feature_map,
      bootstrap_on_setup: DEFAULT_PROJECT_CONFIG.documentation.bootstrap_on_setup,
      screenshots: {
        ...DEFAULT_PROJECT_CONFIG.documentation.screenshots,
        privacy: documentation.screenshotsPrivacy ?? DEFAULT_PROJECT_CONFIG.documentation.screenshots.privacy,
      },
    },
    providers: {
      default_profile: answers.defaultProfile ?? DEFAULT_PROJECT_CONFIG.providers.default_profile,
      roles: answers.roles ?? {},
    },
    integrations: {},
    execution: DEFAULT_PROJECT_CONFIG.execution,
  };

  const directory = resolve(projectRoot, ".factory");
  let localValue: unknown;
  try {
    localValue = JSON.parse(await readFile(resolve(directory, "local.json"), "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const resolved = await resolveProjectConfiguration(projectValue, localValue, { projectRoot });
  await createEnvironment(resolved.config.preview);
  const path = resolve(directory, "project.json");
  await mkdir(directory, { recursive: true });
  let backup: string | undefined;
  try {
    const existing = await readFile(path, "utf8");
    const backups = resolve(directory, "backups");
    await mkdir(backups, { recursive: true });
    backup = resolve(backups, `project-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    await writeFile(backup, existing, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(projectValue, null, 2)}\n`, "utf8");
  await rename(temporary, path);
  return { path, ...(backup ? { backup } : {}), configHash: resolved.configHash, config: resolved.config };
}
