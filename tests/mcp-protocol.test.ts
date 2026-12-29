import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli/app.js";
import { createTestWorkspace } from "./helpers/workspace.js";

async function waitForLines(lines: string[], count: number, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (lines.length < count && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  }
  expect(lines.length).toBeGreaterThanOrEqual(count);
}

describe("factory mcp stdio protocol", () => {
  it("handles MCP initialize, tools/list and structured tool errors over newline-delimited JSON-RPC", async () => {
    const workspace = await createTestWorkspace();
    const input = new PassThrough();
    const output: string[] = [];
    const errors: string[] = [];
    const runtime = {
      cwd: workspace.root,
      env: { FACTORY_HOME: workspace.factoryHome },
      stdin: input,
      stdout: (line: string) => output.push(line),
      stderr: (line: string) => errors.push(line),
    };
    try {
      const running = runCli(["mcp"], runtime);
      input.write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      })}\n`);
      await waitForLines(output, 1);
      const init = JSON.parse(output[0]!) as {
        id: number;
        result: { protocolVersion: string; serverInfo: { name: string }; capabilities: { tools: unknown }; instructions: string };
      };
      expect(init).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2025-06-18",
          serverInfo: { name: "software-factory" },
        },
      });
      expect(init.result.capabilities.tools).toBeDefined();
      expect(init.result.instructions).toContain("factory_take_task");

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
      await waitForLines(output, 2);
      const listed = JSON.parse(output[1]!) as { id: number; result: { tools: Array<{ name: string; inputSchema: unknown }> } };
      const names = listed.result.tools.map((tool) => tool.name);
      expect(names).toEqual([
        "factory_list_tasks",
        "factory_get_status",
        "factory_wait",
        "factory_list_questions",
        "factory_create_task",
        "factory_publish_task",
        "factory_take_task",
        "factory_answer_questions",
        "factory_confirm_preview",
        "factory_approve_local",
        "factory_resume_run",
      ]);

      input.write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "factory_get_status", arguments: {} },
      })}\n`);
      await waitForLines(output, 3);
      const failed = JSON.parse(output[2]!) as {
        id: number;
        result: { isError: boolean; structuredContent: { error: string } };
      };
      expect(failed).toMatchObject({
        id: 3,
        result: { isError: true, structuredContent: { error: "status_target_missing" } },
      });

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "unknown_tool", arguments: {} } })}\n`);
      await waitForLines(output, 4);
      expect(JSON.parse(output[3]!)).toMatchObject({
        id: 4,
        result: { isError: true, structuredContent: { error: "mcp_tool_not_found" } },
      });

      input.end();
      expect(await running).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await workspace.cleanup();
    }
  });
});
