import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli/app.js";
import { inspectDocumentation, writeProjectConfiguration } from "../src/setup/index.js";
import { createTestWorkspace } from "./helpers/workspace.js";

const answers = {
  id: "portal",
  name: "Customer Portal",
  repository: "example-org/portal",
  githubProject: 12,
  verification: [{ command: "pnpm test" }],
};

describe("writeProjectConfiguration", () => {
  it("writes a validated configuration with safe defaults", async () => {
    const workspace = await createTestWorkspace();
    try {
      const result = await writeProjectConfiguration(workspace.root, answers);
      expect(result.configHash).toMatch(/^[a-f0-9]{64}$/);
      expect(result.config.test_integration.mode).toBe("pull_request");
      expect(result.config.preview.adapter).toBe("manual");
      expect(result.config.documentation.user_path).toBe("docs/user");
      const written = JSON.parse(await readFile(result.path, "utf8")) as { project: { repository: { remote: string } } };
      expect(written.project.repository.remote).toBe("https://github.com/example-org/portal");
    } finally {
      await workspace.cleanup();
    }
  });

  it("switches to a direct merge when the test pull request is disabled", async () => {
    const workspace = await createTestWorkspace();
    try {
      const result = await writeProjectConfiguration(workspace.root, { ...answers, testPullRequest: false });
      expect(result.config.test_integration.mode).toBe("direct_merge");
    } finally {
      await workspace.cleanup();
    }
  });

  it("rejects conflicting branches, an unusable preview and a malformed repository", async () => {
    const workspace = await createTestWorkspace();
    try {
      await expect(writeProjectConfiguration(workspace.root, { ...answers, production: "test", test: "test" }))
        .rejects.toMatchObject({ code: "config_branches_conflict" });
      await expect(writeProjectConfiguration(workspace.root, { ...answers, preview: { adapter: "existing_command" } }))
        .rejects.toMatchObject({ code: "environment_config_invalid" });
      await expect(writeProjectConfiguration(workspace.root, { ...answers, repository: "portal" }))
        .rejects.toMatchObject({ code: "invalid_repository" });
    } finally {
      await workspace.cleanup();
    }
  });

  it("preserves existing Status column mappings when rewriting the configuration", async () => {
    const workspace = await createTestWorkspace();
    try {
      const mapping = { backlog: "i1", ready: "r1", in_progress: "p1", review: "v1", done: "d1" };
      await writeProjectConfiguration(workspace.root, { ...answers, statusColumns: mapping });
      const preserved = await writeProjectConfiguration(workspace.root, { ...answers, name: "Renamed" });
      expect(preserved.config.project.github_project.status_columns).toEqual(mapping);
    } finally {
      await workspace.cleanup();
    }
  });

  it("backs up an existing configuration before replacing it", async () => {
    const workspace = await createTestWorkspace();
    try {
      const first = await writeProjectConfiguration(workspace.root, answers);
      const second = await writeProjectConfiguration(workspace.root, { ...answers, name: "Renamed" });
      expect(second.backup).toBeDefined();
      const backups = await readdir(resolve(workspace.root, ".factory/backups"));
      expect(backups).toHaveLength(1);
      const backup = JSON.parse(await readFile(second.backup!, "utf8")) as { project: { name: string } };
      expect(backup.project.name).toBe("Customer Portal");
      const current = JSON.parse(await readFile(first.path, "utf8")) as { project: { name: string } };
      expect(current.project.name).toBe("Renamed");
    } finally {
      await workspace.cleanup();
    }
  });
});

describe("inspectDocumentation", () => {
  const paths = { user: "docs/user", technical: "docs/technical", assets: "docs/assets", featureMap: ".factory/feature-map.json" };

  it("reports an empty project, a documented project and an invalid feature map", async () => {
    const workspace = await createTestWorkspace();
    try {
      expect(await inspectDocumentation(workspace.root, paths)).toEqual({
        userDocuments: 0, technicalDocuments: 0, screenshots: 0, featureMap: "missing", features: 0,
      });

      await mkdir(resolve(workspace.root, "docs/user"), { recursive: true });
      await mkdir(resolve(workspace.root, "docs/technical"), { recursive: true });
      await mkdir(resolve(workspace.root, "docs/assets"), { recursive: true });
      await writeFile(resolve(workspace.root, "docs/user/guide.md"), "# Guide\n");
      await writeFile(resolve(workspace.root, "docs/technical/overview.md"), "# Overview\n");
      await writeFile(resolve(workspace.root, "docs/assets/shot.png"), "x");
      await mkdir(resolve(workspace.root, ".factory"), { recursive: true });
      await writeFile(resolve(workspace.root, paths.featureMap), JSON.stringify({
        version: 1,
        features: [{ id: "orders-export", title: "Export", user_doc: "docs/user/guide.md", technical_doc: "docs/technical/overview.md" }],
      }));
      expect(await inspectDocumentation(workspace.root, paths)).toEqual({
        userDocuments: 1, technicalDocuments: 1, screenshots: 1, featureMap: "valid", features: 1,
      });

      await writeFile(resolve(workspace.root, paths.featureMap), JSON.stringify({ version: 2, features: [] }));
      expect((await inspectDocumentation(workspace.root, paths)).featureMap).toBe("invalid");
    } finally {
      await workspace.cleanup();
    }
  });
});

describe("factory setup command", () => {
  it("writes the configuration, shows it and reports documentation in doctor", async () => {
    const workspace = await createTestWorkspace();
    const output: string[] = [];
    const errors: string[] = [];
    const runtime = {
      cwd: workspace.root,
      env: { FACTORY_HOME: workspace.factoryHome },
      stdout: (line: string) => output.push(line),
      stderr: (line: string) => errors.push(line),
    };
    try {
      expect(await runCli([
        "setup", "--id", "portal", "--name", "Customer Portal", "--repository", "example-org/portal",
        "--github-project", "12", "--verify", "pnpm test", "--preview-adapter", "manual",
      ], runtime)).toBe(0);
      expect(JSON.parse(output.at(-1)!).configHash).toMatch(/^[a-f0-9]{64}$/);

      expect(await runCli(["setup", "--show"], runtime)).toBe(0);
      const shown = JSON.parse(output.at(-1)!) as { project: { id: string }; testIntegration: { mode: string } };
      expect(shown).toMatchObject({ project: { id: "portal" }, testIntegration: { mode: "pull_request" } });

      expect(await runCli(["doctor"], runtime)).toBe(0);
      const doctor = JSON.parse(output.at(-1)!) as { documentation: { featureMap: string }; warnings: string[] };
      expect(doctor.documentation.featureMap).toBe("missing");
      expect(doctor.warnings.join(" ")).toContain("Documentation is incomplete");

      expect(await runCli(["setup", "--id", "portal"], runtime)).toBe(1);
      expect(JSON.parse(errors.at(-1)!).error).toBe("setup_incomplete");

      expect(await runCli(["docs", "bootstrap"], runtime)).toBe(1);
      expect(JSON.parse(errors.at(-1)!).error).toBe("provider_profile_not_found");
    } finally {
      await workspace.cleanup();
    }
  });

  it("auto-connects Sentry when a token is available, and never fails setup otherwise", async () => {
    const workspace = await createTestWorkspace();
    const output: string[] = [];
    const sentryFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/0/organizations/")) return Response.json([{ slug: "example-org" }]);
      if (url.endsWith("/api/0/projects/example-org/")) return Response.json([{ slug: "portal" }]);
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    const runtime = {
      cwd: workspace.root,
      env: { FACTORY_HOME: workspace.factoryHome, SENTRY_AUTH_TOKEN: "sntrys-token" },
      stdout: (line: string) => output.push(line),
      stderr: () => undefined,
      fetch: sentryFetch,
    };
    try {
      expect(await runCli([
        "setup", "--id", "portal", "--name", "Customer Portal", "--repository", "example-org/portal",
        "--github-project", "12", "--verify", "pnpm test",
      ], runtime)).toBe(0);
      expect(JSON.parse(output.at(-1)!).sentry).toMatchObject({ status: "connected", organization: "example-org", project: "portal" });

      const project = JSON.parse(await readFile(resolve(workspace.root, ".factory/project.json"), "utf8")) as { integrations: { sentry: { enabled: boolean } } };
      expect(project.integrations.sentry.enabled).toBe(true);
      const local = JSON.parse(await readFile(resolve(workspace.root, ".factory/local.json"), "utf8")) as { credentials: Record<string, unknown> };
      expect(local.credentials.sentry).toEqual({ type: "env", name: "SENTRY_AUTH_TOKEN" });

      const unreachable = {
        ...runtime,
        env: { FACTORY_HOME: workspace.factoryHome, SENTRY_AUTH_TOKEN: "sntrys-token" },
        fetch: (async () => new Response("denied", { status: 403 })) as unknown as typeof fetch,
      };
      expect(await runCli(["setup", "--id", "portal", "--name", "Customer Portal", "--repository", "example-org/portal", "--github-project", "12", "--verify", "pnpm test"], unreachable)).toBe(0);
      expect(JSON.parse(output.at(-1)!).sentry).toMatchObject({ status: "unavailable" });
    } finally {
      await workspace.cleanup();
    }
  });
});
