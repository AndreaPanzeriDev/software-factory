import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FactoryError } from "../errors/factory-error.js";
import { FACTORY_AGENT_INSTRUCTIONS } from "../mcp/instructions.js";

export const AGENT_CLIENTS = ["claude_code", "codex", "opencode"] as const;
export type AgentClient = typeof AGENT_CLIENTS[number];

export interface AgentIntegrationOptions {
  projectRoot: string;
  clients: AgentClient[];
  /** Explicit argv used to launch the MCP server; defaults to the project wrapper or this CLI entry point. */
  command?: string[];
  env?: NodeJS.ProcessEnv;
  argv?: string[];
}

export interface AgentClientInstall {
  client: AgentClient;
  files: string[];
  changed: string[];
  mcp: { command: string; args: string[] };
}

export interface AgentIntegrationResult {
  clients: AgentClientInstall[];
  instructions: string;
}

const OPENCODE_INSTRUCTIONS_PATH = ".factory/agent/INSTRUCTIONS.md";
const CODEX_CONFIG_PATH = ".codex/config.toml";
const MANAGED_START = "<!-- software-factory:start -->";
const MANAGED_END = "<!-- software-factory:end -->";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseAgentClients(value: string | undefined): AgentClient[] {
  if (!value || !value.trim()) return [];
  const requested = value.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  const unique: AgentClient[] = [];
  for (const entry of requested) {
    if (!(AGENT_CLIENTS as readonly string[]).includes(entry)) {
      throw new FactoryError({
        code: "agent_client_unknown",
        message: `Unknown agent client "${entry}". Use one of: ${AGENT_CLIENTS.join(", ")}`,
      });
    }
    const client = entry as AgentClient;
    if (!unique.includes(client)) unique.push(client);
  }
  return unique;
}

/**
 * The command written into agent client configs. It prefers the project-local
 * container wrapper, then the currently invoked CLI entry point. A machine-specific
 * override can be supplied with FACTORY_MCP_COMMAND.
 */
export function resolveFactoryMcpCommand(input: {
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  argv?: string[];
}): string[] {
  const env = input.env ?? process.env;
  const override = env.FACTORY_MCP_COMMAND?.trim();
  if (override) {
    try {
      const parsed = JSON.parse(override) as unknown;
      if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string") && parsed.length > 0) return parsed;
    } catch {
      // Plain whitespace-separated command below.
    }
    const parts = override.split(/\s+/).filter(Boolean);
    if (parts.length > 0) return parts;
  }
  const wrapper = resolve(input.projectRoot, "software-factory/bin/factory");
  if (existsSync(wrapper)) return [wrapper, "mcp"];
  const argv = input.argv ?? process.argv;
  const entry = argv[1] ? resolve(argv[1]) : undefined;
  if (entry && existsSync(entry) && !/vitest|test/i.test(entry)) return [process.execPath, entry, "mcp"];
  const moduleEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../cli/main.js");
  if (existsSync(moduleEntry)) return [process.execPath, moduleEntry, "mcp"];
  return ["factory", "mcp"];
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeWithBackup(projectRoot: string, path: string, content: string, changed: string[]): Promise<void> {
  const existing = await readOptional(path);
  if (existing === content) return;
  if (existing !== undefined) {
    const backupDir = resolve(projectRoot, ".factory/backups");
    await mkdir(backupDir, { recursive: true });
    const safeName = path.slice(projectRoot.length + 1).replace(/[\\/]/g, "__");
    const backup = resolve(backupDir, `${safeName}-${new Date().toISOString().replace(/[:.]/g, "-")}.bak`);
    await writeFile(backup, existing, "utf8");
  }
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, content, "utf8");
  await rename(temporary, path);
  changed.push(path);
}

function upsertManagedBlock(existing: string | undefined, body: string): string {
  const block = `${MANAGED_START}\n${body.trim()}\n${MANAGED_END}`;
  if (!existing || !existing.trim()) return `${block}\n`;
  const start = existing.indexOf(MANAGED_START);
  const end = existing.indexOf(MANAGED_END);
  if (start >= 0 && end > start) {
    const after = end + MANAGED_END.length;
    return `${existing.slice(0, start)}${block}${existing.slice(after)}`.replace(/\s*$/, "\n");
  }
  return `${existing.replace(/\s*$/, "\n\n")}${block}\n`;
}

function claudeSkillContent(): string {
  const firstLine = FACTORY_AGENT_INSTRUCTIONS.split("\n")[0]?.replace(/^#\s*/, "") ?? "Software Factory control agent";
  return [
    "---",
    "name: factory",
    `description: ${firstLine}`,
    "---",
    "",
    FACTORY_AGENT_INSTRUCTIONS,
    "",
  ].join("\n");
}

function replaceTomlSection(existing: string, header: string, section: string): string {
  const lines = existing.replace(/\r\n/g, "\n").split("\n");
  const output: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      skipping = trimmed === header;
      if (skipping) continue;
    }
    if (!skipping) output.push(line);
  }
  const base = output.join("\n").replace(/\s*$/, "");
  return `${base ? `${base}\n\n` : ""}${section.trim()}\n`;
}

function codexSection(command: string[]): string {
  return [
    "[mcp_servers.factory]",
    `command = ${JSON.stringify(command[0] ?? "")}`,
    `args = [${command.slice(1).map((entry) => JSON.stringify(entry)).join(", ")}]`,
  ].join("\n");
}

function parseJsonObject(text: string | undefined, path: string): Record<string, unknown> {
  if (text === undefined || !text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) throw new Error("expected a JSON object");
    return parsed;
  } catch (error) {
    throw new FactoryError({
      code: "agent_config_invalid",
      message: `Existing agent configuration is not valid JSON: ${path}`,
      cause: error,
    });
  }
}

async function installClaude(projectRoot: string, command: string[], changed: string[]): Promise<string[]> {
  const files: string[] = [];
  const mcpPath = resolve(projectRoot, ".mcp.json");
  const mcpExisting = parseJsonObject(await readOptional(mcpPath), mcpPath);
  const servers = isRecord(mcpExisting.mcpServers) ? mcpExisting.mcpServers : {};
  const nextMcp = {
    ...mcpExisting,
    mcpServers: {
      ...servers,
      factory: {
        type: "stdio",
        command: command[0]!,
        args: command.slice(1),
      },
    },
  };
  await writeWithBackup(projectRoot, mcpPath, `${JSON.stringify(nextMcp, null, 2)}\n`, changed);
  files.push(mcpPath);

  const skillPath = resolve(projectRoot, ".claude/skills/factory/SKILL.md");
  await writeWithBackup(projectRoot, skillPath, claudeSkillContent(), changed);
  files.push(skillPath);
  return files;
}

async function installCodex(projectRoot: string, command: string[], changed: string[]): Promise<string[]> {
  const files: string[] = [];
  const configPath = resolve(projectRoot, CODEX_CONFIG_PATH);
  const existing = await readOptional(configPath);
  const next = replaceTomlSection(existing ?? "", "[mcp_servers.factory]", codexSection(command));
  await writeWithBackup(projectRoot, configPath, next, changed);
  files.push(configPath);

  const agentsPath = resolve(projectRoot, "AGENTS.md");
  const nextAgents = upsertManagedBlock(await readOptional(agentsPath), FACTORY_AGENT_INSTRUCTIONS);
  await writeWithBackup(projectRoot, agentsPath, nextAgents, changed);
  files.push(agentsPath);
  return files;
}

async function installOpenCode(projectRoot: string, command: string[], changed: string[]): Promise<string[]> {
  const files: string[] = [];
  const instructionsPath = resolve(projectRoot, OPENCODE_INSTRUCTIONS_PATH);
  await writeWithBackup(projectRoot, instructionsPath, `${FACTORY_AGENT_INSTRUCTIONS}\n`, changed);
  files.push(instructionsPath);

  const configPath = resolve(projectRoot, "opencode.json");
  const existing = parseJsonObject(await readOptional(configPath), configPath);
  const mcp = isRecord(existing.mcp) ? existing.mcp : {};
  const instructions = Array.isArray(existing.instructions)
    ? existing.instructions.filter((entry): entry is string => typeof entry === "string")
    : [];
  if (!instructions.includes(OPENCODE_INSTRUCTIONS_PATH)) instructions.push(OPENCODE_INSTRUCTIONS_PATH);
  const next = {
    $schema: typeof existing.$schema === "string" ? existing.$schema : "https://opencode.ai/config.json",
    ...existing,
    mcp: {
      ...mcp,
      factory: {
        type: "local",
        command: [...command],
        enabled: true,
      },
    },
    instructions,
  };
  await writeWithBackup(projectRoot, configPath, `${JSON.stringify(next, null, 2)}\n`, changed);
  files.push(configPath);
  return files;
}

/** Installs project-local MCP configuration and instructions for the selected agent clients. */
export async function installAgentIntegrations(options: AgentIntegrationOptions): Promise<AgentIntegrationResult> {
  if (options.clients.length === 0) {
    return { clients: [], instructions: FACTORY_AGENT_INSTRUCTIONS };
  }
  const command = options.command && options.command.length > 0
    ? options.command
    : resolveFactoryMcpCommand({
        projectRoot: options.projectRoot,
        ...(options.env ? { env: options.env } : {}),
        ...(options.argv ? { argv: options.argv } : {}),
      });
  const results: AgentClientInstall[] = [];
  for (const client of options.clients) {
    const changed: string[] = [];
    let files: string[];
    switch (client) {
      case "claude_code":
        files = await installClaude(options.projectRoot, command, changed);
        break;
      case "codex":
        files = await installCodex(options.projectRoot, command, changed);
        break;
      case "opencode":
        files = await installOpenCode(options.projectRoot, command, changed);
        break;
    }
    results.push({
      client,
      files,
      changed,
      mcp: { command: command[0]!, args: command.slice(1) },
    });
  }
  return { clients: results, instructions: FACTORY_AGENT_INSTRUCTIONS };
}

/** Reports which agent integration files exist for the project. */
export async function inspectAgentIntegrations(projectRoot: string): Promise<Array<{ client: AgentClient; configured: boolean }>> {
  const checks: Array<{ client: AgentClient; paths: string[] }> = [
    { client: "claude_code", paths: [".mcp.json", ".claude/skills/factory/SKILL.md"] },
    { client: "codex", paths: [CODEX_CONFIG_PATH, "AGENTS.md"] },
    { client: "opencode", paths: ["opencode.json", OPENCODE_INSTRUCTIONS_PATH] },
  ];
  const result: Array<{ client: AgentClient; configured: boolean }> = [];
  for (const check of checks) {
    let configured = true;
    for (const path of check.paths) {
      const content = await readOptional(resolve(projectRoot, path));
      if (content === undefined || (!content.includes("factory") && !content.includes("software-factory"))) {
        configured = false;
        break;
      }
    }
    result.push({ client: check.client, configured });
  }
  return result;
}
