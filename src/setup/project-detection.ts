import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { FactoryError } from "../errors/factory-error.js";
import type { SetupAnswers } from "./setup-service.js";

export const DEFAULT_ONBOARD_GITIGNORE = [
  "/software-factory/",
  ".factory/local.json",
  ".factory/backups/",
  ".factory/worktrees/",
  ".factory/ui/",
] as const;

export function parseGitHubRemote(remote: string): { owner: string; name: string; httpsUrl: string } | undefined {
  const value = remote.trim().replace(/\/$/, "");
  const match = value.match(/^(?:git@|ssh:\/\/git@)github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/)
    ?? value.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/);
  if (!match) return undefined;
  const [, owner, name] = match;
  if (!owner || !name || owner === "." || name === "..") return undefined;
  return { owner, name, httpsUrl: `https://github.com/${owner}/${name}` };
}

export function sanitizeProjectId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "factory-project";
}

export function isValidVerificationCommand(command: string): boolean {
  const value = command.trim();
  if (!value) return false;
  // Reject placeholders such as "<comando-di-test>" or "<test-command>" while allowing normal shell redirection like "< file".
  return !/<[a-zA-Z][a-zA-Z0-9 _-]*>/.test(value);
}

export function mergeGitignore(existing: string, required: readonly string[] = DEFAULT_ONBOARD_GITIGNORE): string {
  const lines = existing.replace(/\r\n/g, "\n").split("\n");
  const normalized = new Set(
    lines
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => line.replace(/\/+$/, "")),
  );
  const missing = required.filter((entry) => !normalized.has(entry.replace(/\/+$/, "")));
  const base = existing.replace(/\s*$/, "");
  const parts = base ? [base] : [];
  if (missing.length > 0) parts.push(missing.join("\n"));
  return `${parts.join("\n")}\n`;
}

const AGENT_INTEGRATION_PATHS = [
  ".mcp.json",
  ".claude/skills/factory/SKILL.md",
  ".codex/config.toml",
  "AGENTS.md",
  "CLAUDE.md",
  "opencode.json",
  ".factory/agent/INSTRUCTIONS.md",
] as const;

export function isOnlyOnboardChanges(statusPorcelain: string): boolean {
  return statusPorcelain
    .split("\n")
    .filter((line) => line.trim() !== "")
    .every((line) => {
      const raw = line.slice(3).trim().replace(/^"|"$/g, "");
      const target = raw.includes(" -> ") ? raw.split(" -> ").at(-1)! : raw;
      return target === ".gitignore"
        || target.startsWith(".factory/")
        || target.startsWith("software-factory/")
        || (AGENT_INTEGRATION_PATHS as readonly string[]).includes(target);
    });
}

async function readJsonIfPresent(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new FactoryError({ code: "onboard_stack_detection_failed", message: `Unable to parse ${path}`, cause: error });
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await readFile(path, "utf8");
    return true;
  } catch {
    return false;
  }
}

function packageManager(files: Set<string>): string {
  if (files.has("pnpm-lock.yaml")) return "pnpm";
  if (files.has("yarn.lock")) return "yarn";
  if (files.has("bun.lockb") || files.has("bun.lock")) return "bun";
  return "npm";
}

async function lockfileSet(root: string): Promise<Set<string>> {
  const names = ["pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock", "package-lock.json"];
  const present = await Promise.all(names.map(async (name) => ((await fileExists(resolve(root, name))) ? name : undefined)));
  return new Set(present.filter((name): name is string => name !== undefined));
}

export async function detectVerificationCandidates(projectRoot: string): Promise<string[]> {
  const root = resolve(projectRoot);
  const candidates: string[] = [];
  const packageJson = await readJsonIfPresent(resolve(root, "package.json"));
  if (packageJson) {
    const pm = packageManager(await lockfileSet(root));
    const scripts = (packageJson.scripts ?? {}) as Record<string, unknown>;
    for (const script of ["test", "test:unit", "test:ci", "typecheck", "check"]) {
      const value = scripts[script];
      if (typeof value === "string" && value.trim() && !/no test specified/i.test(value)) {
        candidates.push(`${pm} run ${script}`);
      }
    }
  }
  if (await fileExists(resolve(root, "Cargo.toml"))) candidates.push("cargo test");
  if (await fileExists(resolve(root, "go.mod"))) candidates.push("go test ./...");
  if (await fileExists(resolve(root, "pyproject.toml")) || await fileExists(resolve(root, "pytest.ini"))) {
    candidates.push("python3 -m pytest");
  }
  try {
    const makefile = await readFile(resolve(root, "Makefile"), "utf8");
    if (/^test:/m.test(makefile)) candidates.push("make test");
  } catch {
    // No Makefile.
  }
  // A clean repository always passes whitespace validation; it is a safe, non-empty fallback.
  candidates.push("git diff --check");
  return [...new Set(candidates)];
}

export async function detectPreviewConfiguration(projectRoot: string): Promise<NonNullable<SetupAnswers["preview"]>> {
  const root = resolve(projectRoot);
  const packageJson = await readJsonIfPresent(resolve(root, "package.json"));
  const scripts = ((packageJson?.scripts ?? {}) as Record<string, unknown>) ?? {};
  const dependencies = {
    ...((packageJson?.dependencies ?? {}) as Record<string, unknown>),
    ...((packageJson?.devDependencies ?? {}) as Record<string, unknown>),
  };
  const pm = packageManager(await lockfileSet(root));

  if (typeof scripts.storybook === "string" && scripts.storybook.trim()) {
    return {
      adapter: "storybook",
      command: [pm, "run", "storybook"],
      url: "http://127.0.0.1:6006",
      healthPath: "/",
      reuseRunning: true,
      startIfNeeded: true,
    };
  }
  for (const script of ["dev", "start"]) {
    if (typeof scripts[script] === "string" && scripts[script].trim()) {
      const defaultPort = "vite" in dependencies && !("next" in dependencies) ? 5173 : 3000;
      return {
        adapter: "existing_command",
        command: [pm, "run", script],
        url: `http://127.0.0.1:${defaultPort}`,
        healthPath: "/",
        reuseRunning: true,
        startIfNeeded: true,
      };
    }
  }
  return { adapter: "manual", url: "http://127.0.0.1:3000", healthPath: "/" };
}
