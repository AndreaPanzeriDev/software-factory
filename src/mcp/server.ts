import { FactoryError } from "../errors/factory-error.js";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpToolHandler {
  definition: McpToolDefinition;
  call(input: Record<string, unknown>): Promise<unknown>;
}

export interface McpServerOptions {
  name: string;
  version: string;
  instructions: string;
  tools: McpToolHandler[];
  input: NodeJS.ReadableStream;
  writeLine(line: string): void;
  log?(line: string): void;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

function serializeError(error: unknown): Record<string, unknown> {
  if (error instanceof FactoryError) {
    return {
      error: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  return {
    error: "mcp_tool_error",
    message: error instanceof Error ? error.message : String(error),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

/**
 * Minimal MCP stdio server over newline-delimited JSON-RPC 2.0.
 * It deliberately supports only the local tool surface the factory exposes.
 */
export function createMcpServer(options: McpServerOptions): { close(): void; done: Promise<void> } {
  const tools = new Map(options.tools.map((tool) => [tool.definition.name, tool]));
  let closed = false;
  let buffer = "";

  const send = (message: unknown): void => {
    if (!closed) options.writeLine(JSON.stringify(message));
  };
  const respond = (id: string | number | null | undefined, result: unknown): void => {
    if (id === undefined) return;
    send({ jsonrpc: "2.0", id, result });
  };
  const fail = (id: string | number | null | undefined, code: number, message: string): void => {
    if (id === undefined) return;
    send({ jsonrpc: "2.0", id, error: { code, message } });
  };

  const handleToolCall = async (id: string | number | null | undefined, params: unknown): Promise<void> => {
    const request = asRecord(params);
    const name = typeof request.name === "string" ? request.name : "";
    const tool = tools.get(name);
    if (!tool) {
      const detail = { error: "mcp_tool_not_found", message: `Unknown tool: ${name}` };
      respond(id, {
        content: [{ type: "text", text: JSON.stringify(detail) }],
        structuredContent: detail,
        isError: true,
      });
      return;
    }
    try {
      const args = asRecord(request.arguments);
      const payload = await tool.call(args);
      const result: McpToolResult = {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        ...(payload !== null && typeof payload === "object" && !Array.isArray(payload)
          ? { structuredContent: payload as Record<string, unknown> }
          : {}),
      };
      respond(id, result);
    } catch (error) {
      const detail = serializeError(error);
      respond(id, {
        content: [{ type: "text", text: JSON.stringify(detail) }],
        structuredContent: detail,
        isError: true,
      } satisfies McpToolResult);
    }
  };

  const handleMessage = async (message: JsonRpcMessage): Promise<void> => {
    const id = message.id;
    const method = typeof message.method === "string" ? message.method : "";
    // Responses/notifications without a method are ignored.
    if (!method) return;
    if (id === undefined && method.startsWith("notifications/")) return;
    switch (method) {
      case "initialize": {
        const params = asRecord(message.params);
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
        const protocolVersion = requested && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        respond(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: options.name, version: options.version },
          instructions: options.instructions,
        });
        return;
      }
      case "notifications/initialized":
        return;
      case "ping":
        respond(id, {});
        return;
      case "tools/list":
        respond(id, {
          tools: options.tools.map((tool) => tool.definition),
        });
        return;
      case "tools/call":
        await handleToolCall(id, message.params);
        return;
      case "resources/list":
        respond(id, { resources: [] });
        return;
      case "prompts/list":
        respond(id, { prompts: [] });
        return;
      default:
        if (id !== undefined) fail(id, -32601, `Method not found: ${method}`);
    }
  };

  const handleLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    void handleMessage(message).catch((error: unknown) => {
      options.log?.(error instanceof Error ? error.message : String(error));
    });
  };

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const finish = (): void => {
    if (closed) return;
    closed = true;
    resolveDone();
  };
  const onData = (chunk: Buffer | string): void => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      handleLine(line);
      newline = buffer.indexOf("\n");
    }
  };
  const onEnd = (): void => {
    if (buffer.trim()) handleLine(buffer);
    buffer = "";
    finish();
  };
  const onError = (error: Error): void => {
    options.log?.(error.message);
    finish();
  };

  options.input.on("data", onData);
  options.input.on("end", onEnd);
  options.input.on("close", onEnd);
  options.input.on("error", onError);
  if ("resume" in options.input && typeof options.input.resume === "function") options.input.resume();

  return {
    close() {
      options.input.removeListener("data", onData);
      options.input.removeListener("end", onEnd);
      options.input.removeListener("close", onEnd);
      options.input.removeListener("error", onError);
      finish();
    },
    done,
  };
}
