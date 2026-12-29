import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli/app.js";
import { installAgentIntegrations, parseAgentClients, resolveFactoryMcpCommand } from "../src/setup/index.js";
import { createTestWorkspace } from "./helpers/workspace.js";

describe("agent MCP integration setup", () => {
  it("parses client names and rejects unknown clients", () => {
    expect(parseAgentClients("claude_code, codex,opencode,codex")).toEqual(["claude_code", "codex", "opencode"]);
    expect(parseAgentClients(undefined)).toEqual([]);
    expect(() => parseAgentClients("claude_code,bogus")).toThrowError(expect.objectContaining({ code: "agent_client_unknown" }));
  });

  it("writes and preserves project-local configs for all three clients idempotently", async () => {
    const workspace = await createTestWorkspace();
    try {
      await writeFile(resolve(workspace.root, "opencode.json"), JSON.stringify({
        theme: "dark",
        mcp: { other: { type: "local", command: ["other"] } },
        instructions: ["README.md"],
      }, null, 2), "utf8");
      await writeFile(resolve(workspace.root, ".mcp.json"), JSON.stringify({
        mcpServers: { other: { command: "other" } },
      }, null, 2), "utf8");
      await mkdir(resolve(workspace.root, ".codex"), { recursive: true });
      await writeFile(resolve(workspace.root, ".codex/config.toml"), "model = \"gpt-5\"\n", "utf8");
      await writeFile(resolve(workspace.root, "AGENTS.md"), "# Existing instructions\n", "utf8");

      const command = ["/opt/factory", "mcp", "--from-test"];
      const first = await installAgentIntegrations({
        projectRoot: workspace.root,
        clients: ["claude_code", "codex", "opencode"],
        command,
      });
      expect(first.clients).toHaveLength(3);
      const firstChanged = first.clients.flatMap((entry) => entry.changed);
      expect(firstChanged.length).toBeGreaterThanOrEqual(6);

      const claudeMcp = JSON.parse(await readFile(resolve(workspace.root, ".mcp.json"), "utf8")) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(claudeMcp.mcpServers.other).toEqual({ command: "other" });
      expect(claudeMcp.mcpServers.factory).toMatchObject({ command: "/opt/factory", args: ["mcp", "--from-test"] });
      expect(await readFile(resolve(workspace.root, ".claude/skills/factory/SKILL.md"), "utf8"))
        .toContain("factory_answer_questions");

      const codexConfig = await readFile(resolve(workspace.root, ".codex/config.toml"), "utf8");
      expect(codexConfig).toContain("model = \"gpt-5\"");
      expect(codexConfig).toContain("[mcp_servers.factory]");
      expect(codexConfig).toContain("args = [\"mcp\", \"--from-test\"]");
      const agents = await readFile(resolve(workspace.root, "AGENTS.md"), "utf8");
      expect(agents).toContain("# Existing instructions");
      expect(agents).toContain("<!-- software-factory:start -->");

      const opencode = JSON.parse(await readFile(resolve(workspace.root, "opencode.json"), "utf8")) as {
        theme: string;
        mcp: Record<string, unknown>;
        instructions: string[];
      };
      expect(opencode.theme).toBe("dark");
      expect(opencode.mcp.other).toBeDefined();
      expect(opencode.mcp.factory).toEqual({
        type: "local",
        command,
        enabled: true,
      });
      expect(opencode.instructions).toEqual(["README.md", ".factory/agent/INSTRUCTIONS.md"]);
      expect(await readFile(resolve(workspace.root, ".factory/agent/INSTRUCTIONS.md"), "utf8"))
        .toContain("factory_take_task");

      // Running again is a no-op and keeps a single managed instruction block.
      const second = await installAgentIntegrations({
        projectRoot: workspace.root,
        clients: ["claude_code", "codex", "opencode"],
        command,
      });
      expect(second.clients.flatMap((entry) => entry.changed)).toEqual([]);
      expect((await readFile(resolve(workspace.root, "AGENTS.md"), "utf8")).match(/software-factory:start/g)).toHaveLength(1);
    } finally {
      await workspace.cleanup();
    }
  });

  it("installs integrations from factory setup --agent", async () => {
    const workspace = await createTestWorkspace();
    const output: string[] = [];
    const runtime = {
      cwd: workspace.root,
      env: { FACTORY_HOME: workspace.factoryHome, FACTORY_MCP_COMMAND: "node /opt/factory/dist/cli/main.js mcp" },
      stdout: (line: string) => output.push(line),
      stderr: () => undefined,
    };
    try {
      expect(await runCli([
        "setup", "--id", "portal", "--name", "Portal", "--repository", "example-org/portal",
        "--github-project", "12", "--verify", "pnpm test", "--agent", "codex",
      ], runtime)).toBe(0);
      const result = JSON.parse(output.at(-1)!) as { integrations: { clients: Array<{ client: string; files: string[] }> } };
      expect(result.integrations.clients[0]!.client).toBe("codex");
      expect(await readFile(resolve(workspace.root, ".codex/config.toml"), "utf8")).toContain("[mcp_servers.factory]");
    } finally {
      await workspace.cleanup();
    }
  });

  it("installs integrations through the CLI and rejects malformed existing config", async () => {
    const workspace = await createTestWorkspace();
    const output: string[] = [];
    const errors: string[] = [];
    const runtime = {
      cwd: workspace.root,
      env: { FACTORY_HOME: workspace.factoryHome, FACTORY_MCP_COMMAND: "/usr/local/bin/factory mcp" },
      stdout: (line: string) => output.push(line),
      stderr: (line: string) => errors.push(line),
    };
    try {
      expect(await runCli(["agent", "install", "--agent", "opencode"], runtime)).toBe(0);
      const result = JSON.parse(output.at(-1)!) as { clients: Array<{ client: string; files: string[] }> };
      expect(result.clients[0]!.client).toBe("opencode");
      expect(result.clients[0]!.files.some((file) => file.endsWith("opencode.json"))).toBe(true);
      expect(resolveFactoryMcpCommand({ projectRoot: workspace.root, env: runtime.env })).toEqual(["/usr/local/bin/factory", "mcp"]);

      expect(await runCli(["agent", "install", "--agent", "nope"], runtime)).toBe(1);
      expect(JSON.parse(errors.at(-1)!).error).toBe("agent_client_unknown");

      await writeFile(resolve(workspace.root, "opencode.json"), "{ not json", "utf8");
      expect(await runCli(["agent", "install", "--agent", "opencode"], runtime)).toBe(1);
      expect(JSON.parse(errors.at(-1)!).error).toBe("agent_config_invalid");
    } finally {
      await workspace.cleanup();
    }
  });
});
