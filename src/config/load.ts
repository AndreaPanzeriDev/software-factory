import { access, readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { FactoryError } from "../errors/factory-error.js";
import { SchemaValidator } from "../contracts/schema-validator.js";
import type { ProjectConfig, RoleName } from "../contracts/generated/project-config.js";
import type { LocalConfig, Profile } from "../contracts/generated/local-config.js";
import { DEFAULT_PROJECT_CONFIG, DEFAULT_PROVIDER_PROFILES, ROUTABLE_ROLES } from "./defaults.js";
import { hashConfiguration } from "./hash.js";

export type CredentialReference = NonNullable<LocalConfig["credentials"]>[string];
export type ResolvedProjectConfig = ProjectConfig & {
  credentials?: Record<string, CredentialReference>;
  provider_profiles?: Record<string, Profile>;
};

export interface ResolveConfigOptions {
  projectRoot?: string;
  schemasDirectory?: string;
  validator?: SchemaValidator;
  providerProfiles?: readonly string[];
}

export interface LoadedProjectConfig {
  config: ResolvedProjectConfig;
  configHash: string;
  warnings: string[];
}

function mergeRecords(base: unknown, override: unknown): unknown {
  if (base === undefined) return structuredClone(override);
  if (override === undefined) return structuredClone(base);
  if (Array.isArray(override)) return structuredClone(override);
  if (base !== null && override !== null && typeof base === "object" && typeof override === "object" && !Array.isArray(base)) {
    const output: Record<string, unknown> = { ...(base as Record<string, unknown>) };
    for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
      output[key] = mergeRecords(output[key], value);
    }
    return output;
  }
  return structuredClone(override);
}

async function readJson(path: string, optional = false): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new FactoryError({
      code: "config_read_failed",
      message: `Unable to read configuration: ${path}`,
      cause: error,
    });
  }
}

function fail(code: string, message: string, details?: Record<string, unknown>): never {
  throw new FactoryError({ code, message, ...(details ? { details } : {}) });
}

export function assertNoSecrets(value: unknown, path = "$"): void {
  if (typeof value === "string") {
    if (/\b(?:sk|pk)-[A-Za-z0-9_-]{8,}\b|\bghp_[A-Za-z0-9_=-]{8,}\b|\bgithub_pat_[A-Za-z0-9_=-]{8,}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+/=-]+/.test(value)) {
      fail("config_secret_detected", `Possible inline secret at ${path}`);
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value)) {
    if (/^(?:api[_-]?key|token|secret|password|passwd|authorization|private[_-]?key)$/i.test(key)) {
      fail("config_secret_field", `Secret-bearing fields are not allowed at ${path}.${key}`);
    }
    assertNoSecrets(nested, `${path}.${key}`);
  }
}

function assertRepositoryPath(projectRoot: string, path: string, field: string): void {
  const absolute = resolve(projectRoot, path);
  const rel = relative(projectRoot, absolute);
  if (isAbsolute(path) || rel === "" || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
    fail("config_path_outside_project", `${field} must identify a child path inside the project`, { path });
  }
}

function assertRemoteMatchesProject(config: ResolvedProjectConfig): void {
  const { owner, name, remote } = config.project.repository;
  const normalized = remote.replace(/\.git\/?$/, "").replace(/\/$/, "");
  if (!normalized.endsWith(`/${owner}/${name}`)) {
    fail("config_repository_mismatch", "Repository remote does not match owner/name", { remote, owner, name });
  }
}

function validateBusinessRules(
  config: ResolvedProjectConfig,
  projectRoot: string,
  providerProfiles: readonly string[],
  warnings: string[],
): void {
  if (config.branches.production === config.branches.test) {
    fail("config_branches_conflict", "Production and test branches must differ");
  }
  if (!config.branches.feature_prefix.trim()) {
    fail("config_invalid_branch_prefix", "Feature branch prefix cannot be blank");
  }
  const statusColumns = config.project.github_project.status_columns;
  if (statusColumns && new Set(Object.values(statusColumns)).size !== Object.keys(statusColumns).length) {
    fail("config_duplicate_status_column", "Each factory stage must map to a distinct GitHub Status option ID");
  }
  assertRemoteMatchesProject(config);

  const commandIds = new Set<string>();
  for (const command of config.verification.commands) {
    if (!command.command.trim()) fail("config_empty_verification_command", `Verification command ${command.id} is blank`);
    if (commandIds.has(command.id)) fail("config_duplicate_verification_command", `Duplicate verification command: ${command.id}`);
    commandIds.add(command.id);
  }

  if (!config.preview.healthcheck.path.startsWith("/")) {
    fail("config_invalid_healthcheck", "Preview healthcheck path must start with /");
  }
  const previewUrl = new URL(config.preview.url);
  if (!["http:", "https:"].includes(previewUrl.protocol)) {
    fail("config_invalid_preview_url", "Preview URL must use HTTP or HTTPS");
  }

  for (const [field, path] of Object.entries({
    user_path: config.documentation.user_path,
    technical_path: config.documentation.technical_path,
    assets_path: config.documentation.assets_path,
    feature_map: config.documentation.feature_map,
  })) {
    assertRepositoryPath(projectRoot, path, `documentation.${field}`);
  }
  if (config.documentation.bootstrap_on_setup === "skip") {
    warnings.push("Documentation bootstrap is skipped; the project may not satisfy documentation gates");
  }
  const viewportNames = new Set<string>();
  for (const viewport of config.documentation.screenshots.viewports) {
    if (viewportNames.has(viewport.name)) fail("config_duplicate_viewport", `Duplicate viewport: ${viewport.name}`);
    viewportNames.add(viewport.name);
  }

  const available = new Set([...providerProfiles, ...Object.keys(config.provider_profiles ?? {})]);
  if (!available.has(config.providers.default_profile)) {
    fail("config_unknown_provider_profile", `Unknown provider profile: ${config.providers.default_profile}`);
  }
  const roleNames = new Set<string>(ROUTABLE_ROLES);
  for (const [role, roleConfig] of Object.entries(config.providers.roles)) {
    if (!roleConfig) continue;
    if (!roleNames.has(role)) fail("config_unknown_provider_role", `Unknown provider role: ${role}`);
    if (!available.has(roleConfig.profile)) {
      fail("config_unknown_provider_profile", `Unknown provider profile for ${role}: ${roleConfig.profile}`);
    }
    for (const dependency of roleConfig.independent_from ?? []) {
      if (!roleNames.has(dependency)) fail("config_unknown_provider_role", `Unknown independent role: ${dependency}`);
      if (dependency === role) fail("config_invalid_independence", `${role} cannot be independent from itself`);
    }
  }

  for (const [name, credential] of Object.entries(config.credentials ?? {})) {
    if (credential.type === "env" && !credential.name) {
      fail("config_invalid_credential", `Environment credential ${name} requires a variable name`);
    }
    if (credential.type === "keychain" && (!credential.service || !credential.account)) {
      fail("config_invalid_credential", `Keychain credential ${name} requires service and account`);
    }
  }
  const sentry = config.integrations.sentry;
  if (sentry?.enabled && !config.credentials?.[sentry.credential_ref]) {
    fail("config_missing_credential", `Missing credential reference: ${sentry.credential_ref}`);
  }
}

export async function resolveProjectConfiguration(
  projectValue: unknown,
  localValue: unknown,
  options: ResolveConfigOptions = {},
): Promise<LoadedProjectConfig> {
  const projectRoot = resolve(options.projectRoot ?? process.cwd());
  const validator = options.validator ?? await SchemaValidator.create(options.schemasDirectory);
  assertNoSecrets(projectValue, "$.project");
  if (localValue !== undefined) assertNoSecrets(localValue, "$.local");

  const merged = mergeRecords(DEFAULT_PROJECT_CONFIG, projectValue);
  const config = validator.validate<ResolvedProjectConfig>("project-config.schema.json", merged);
  const local = localValue === undefined
    ? undefined
    : validator.validate<LocalConfig>("local-config.schema.json", localValue);

  if (local?.preview) {
    config.preview.config = mergeRecords(config.preview.config, local.preview.config) as Record<string, unknown>;
  }
  if (local?.providers) {
    config.providers.default_profile = local.providers.default_profile;
    if (local.providers.profiles) config.provider_profiles = structuredClone(local.providers.profiles);
  }
  if (local?.credentials) config.credentials = structuredClone(local.credentials);

  const warnings: string[] = [];
  validateBusinessRules(
    config,
    projectRoot,
    options.providerProfiles ?? DEFAULT_PROVIDER_PROFILES,
    warnings,
  );
  if (config.documentation.bootstrap_on_setup === "validate_only") {
    try {
      await access(resolve(projectRoot, config.documentation.feature_map));
    } catch (error) {
      throw new FactoryError({
        code: "config_feature_map_missing",
        message: `Feature map is required: ${config.documentation.feature_map}`,
        cause: error,
      });
    }
  }

  return { config, configHash: hashConfiguration(config), warnings };
}

export async function loadProjectConfiguration(
  options: ResolveConfigOptions & { projectRoot: string; localConfigPath?: string },
): Promise<LoadedProjectConfig & { projectConfigPath: string; localConfigPath?: string }> {
  const projectRoot = resolve(options.projectRoot);
  const projectConfigPath = resolve(projectRoot, ".factory/project.json");
  const localConfigPath = options.localConfigPath ?? resolve(projectRoot, ".factory/local.json");
  const [projectValue, localValue] = await Promise.all([
    readJson(projectConfigPath),
    readJson(localConfigPath, true),
  ]);
  const resolved = await resolveProjectConfiguration(projectValue, localValue, {
    ...options,
    projectRoot,
  });
  return {
    ...resolved,
    projectConfigPath,
    ...(localValue === undefined ? {} : { localConfigPath }),
  };
}
