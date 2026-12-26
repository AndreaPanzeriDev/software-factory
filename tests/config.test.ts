import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadProjectConfiguration, resolveProjectConfiguration } from "../src/config/load.js";
import { hashConfiguration } from "../src/config/hash.js";
import { validLocalConfig, validProjectConfig } from "./helpers/config.js";
import { createTestWorkspace } from "./helpers/workspace.js";

async function resolveValid(project: unknown = validProjectConfig, local: unknown = validLocalConfig) {
  const workspace = await createTestWorkspace();
  try {
    return await resolveProjectConfiguration(project, local, { projectRoot: workspace.root });
  } finally {
    await workspace.cleanup();
  }
}

describe("project configuration", () => {
  it("resolves defaults and allowed local overrides", async () => {
    const result = await resolveValid();
    expect(result.config.branches.production).toBe("master");
    expect(result.config.test_integration.mode).toBe("pull_request");
    expect(result.config.preview.adapter).toBe("manual");
    expect(result.config.preview.config).toMatchObject({ project_name: "portal-local" });
    expect(result.config.providers.default_profile).toBe("personal-low-cost");
    expect(result.config.credentials?.sentry).toMatchObject({ type: "env", name: "SENTRY_AUTH_TOKEN" });
    expect(result.configHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("replaces default arrays instead of concatenating them", async () => {
    const project = structuredClone(validProjectConfig);
    Object.assign(project, {
      documentation: {
        screenshots: {
          required_when_visual: true,
          viewports: [{ name: "mobile", width: 375, height: 667 }],
          privacy: "review_required",
        },
      },
    });
    const result = await resolveValid(project);
    expect(result.config.documentation.screenshots.viewports).toHaveLength(1);
  });

  it("rejects unknown fields", async () => {
    const project = { ...validProjectConfig, unexpected: true };
    await expect(resolveValid(project)).rejects.toMatchObject({ code: "contract_validation_failed" });
  });

  it("rejects secrets at arbitrary nested locations", async () => {
    const project = structuredClone(validProjectConfig);
    Object.assign(project, { preview: { config: { apiKey: "secret-value" } } });
    await expect(resolveValid(project)).rejects.toMatchObject({ code: "config_secret_field" });
  });

  it("rejects secret-looking values without rejecting environment variable names", async () => {
    const project = structuredClone(validProjectConfig);
    Object.assign(project, { preview: { config: { example: "Bearer abcdef123456" } } });
    await expect(resolveValid(project)).rejects.toMatchObject({ code: "config_secret_detected" });
    await expect(resolveValid()).resolves.toBeDefined();
  });

  it("rejects identical production and test branches", async () => {
    const project = { ...validProjectConfig, branches: { production: "test", test: "test", feature_prefix: "factory/" } };
    await expect(resolveValid(project)).rejects.toMatchObject({ code: "config_branches_conflict" });
  });

  it("rejects blank verification commands", async () => {
    const project = structuredClone(validProjectConfig);
    project.verification.commands[0]!.command = "   ";
    await expect(resolveValid(project)).rejects.toMatchObject({ code: "config_empty_verification_command" });
  });

  it("rejects documentation paths outside the project", async () => {
    const project = { ...validProjectConfig, documentation: { user_path: "../outside" } };
    await expect(resolveValid(project)).rejects.toMatchObject({ code: "contract_validation_failed" });
  });

  it("rejects unknown provider profiles", async () => {
    const project = structuredClone(validProjectConfig);
    project.providers.default_profile = "not-registered";
    await expect(resolveValid(project, { schema_version: 1 })).rejects.toMatchObject({ code: "config_unknown_provider_profile" });
  });

  it("rejects unauthorized local overrides", async () => {
    const local = { ...validLocalConfig, test_integration: { mode: "direct_merge" } };
    await expect(resolveValid(validProjectConfig, local)).rejects.toMatchObject({ code: "contract_validation_failed" });
  });

  it("requires the credential referenced by an enabled integration", async () => {
    await expect(resolveValid(validProjectConfig, { schema_version: 1 })).rejects.toMatchObject({ code: "config_missing_credential" });
  });

  it("rejects repository remotes that do not match owner/name", async () => {
    const project = structuredClone(validProjectConfig);
    project.project.repository.remote = "https://github.com/another/repository";
    await expect(resolveValid(project)).rejects.toMatchObject({ code: "config_repository_mismatch" });
  });

  it("accepts Status column option ID mappings and rejects duplicate targets", async () => {
    const mapped = structuredClone(validProjectConfig) as typeof validProjectConfig & {
      project: { github_project: { status_columns?: Record<string, string> } };
    };
    mapped.project.github_project.status_columns = {
      backlog: "opt-backlog",
      ready: "opt-ready",
      in_progress: "opt-progress",
      review: "opt-review",
      done: "opt-done",
    };
    const resolved = await resolveValid(mapped);
    expect(resolved.config.project.github_project.status_columns).toEqual(mapped.project.github_project.status_columns);

    const duplicate = structuredClone(mapped);
    duplicate.project.github_project.status_columns!.done = "opt-review";
    await expect(resolveValid(duplicate)).rejects.toMatchObject({ code: "config_duplicate_status_column" });
  });

  it("loads .factory/project.json and local.json from disk", async () => {
    const workspace = await createTestWorkspace();
    try {
      await mkdir(resolve(workspace.root, ".factory"), { recursive: true });
      await Promise.all([
        writeFile(resolve(workspace.root, ".factory/project.json"), JSON.stringify(validProjectConfig)),
        writeFile(resolve(workspace.root, ".factory/local.json"), JSON.stringify(validLocalConfig)),
      ]);
      const result = await loadProjectConfiguration({ projectRoot: workspace.root });
      expect(result.projectConfigPath).toContain(".factory/project.json");
      expect(result.localConfigPath).toContain(".factory/local.json");
    } finally {
      await workspace.cleanup();
    }
  });

  it("requires a feature map in validate_only mode", async () => {
    const project = { ...validProjectConfig, documentation: { bootstrap_on_setup: "validate_only" } };
    await expect(resolveValid(project)).rejects.toMatchObject({ code: "config_feature_map_missing" });
  });
});

describe("configuration hashing", () => {
  it("is stable across object key order", () => {
    expect(hashConfiguration({ b: 2, a: { d: 4, c: 3 } })).toBe(hashConfiguration({ a: { c: 3, d: 4 }, b: 2 }));
  });

  it("changes when the resolved configuration changes", () => {
    expect(hashConfiguration({ value: 1 })).not.toBe(hashConfiguration({ value: 2 }));
  });
});
