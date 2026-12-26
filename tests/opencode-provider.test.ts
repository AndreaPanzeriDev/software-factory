import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { OpenCodeProvider } from "../src/agents/opencode-provider.js";
import type { AttemptResult } from "../src/contracts/generated/attempt-result.js";
import { validAttemptResult } from "./helpers/contracts.js";
import { taskFor } from "./helpers/agents.js";
import { createTestWorkspace } from "./helpers/workspace.js";

function streamFor(result: AttemptResult) {
  return [
    JSON.stringify({ type: "step_start", part: {} }),
    JSON.stringify({ type: "text", part: { text: JSON.stringify(result) } }),
    JSON.stringify({ type: "step_finish", part: { cost: 0, tokens: { input: 10, output: 5 } } }),
  ].join("\n");
}

describe("OpenCodeProvider", () => {
  it("parses JSON events and usage from opencode run", async () => {
    let args: string[] = [];
    const provider = new OpenCodeProvider({
      executor: async (received) => {
        args = received;
        return { stdout: streamFor(validAttemptResult as AttemptResult), stderr: "" };
      },
    });
    const result = await provider.execute(taskFor("build"), { signal: new AbortController().signal, onEvent: () => undefined }) as AttemptResult;
    expect(result).toEqual(validAttemptResult);
    expect(args).toContain("--format");
    expect(args).toContain("opencode-go/kimi-k3.1-pro");
  });

  it("passes fully qualified provider/model IDs without double prefixing", async () => {
    let args: string[] = [];
    const provider = new OpenCodeProvider({
      model: "anthropic/claude-sonnet-4",
      executor: async (received) => {
        args = received;
        return { stdout: streamFor(validAttemptResult as AttemptResult), stderr: "" };
      },
    });
    await provider.execute(taskFor("build"), { signal: new AbortController().signal, onEvent: () => undefined });
    expect(args[args.indexOf("--model") + 1]).toBe("anthropic/claude-sonnet-4");
  });

  it("rejects output without a JSON object", async () => {
    const provider = new OpenCodeProvider({ executor: async () => ({ stdout: "not json", stderr: "" }) });
    await expect(provider.execute(taskFor("build"), { signal: new AbortController().signal, onEvent: () => undefined }))
      .rejects.toMatchObject({ code: "provider_output_empty" });
  });

  it("cancels the active execution", async () => {
    let captured: AbortSignal | undefined;
    const provider = new OpenCodeProvider({
      executor: async (_args, options) => {
        captured = options.signal;
        return { stdout: streamFor(validAttemptResult as AttemptResult), stderr: "" };
      },
    });
    const execution = provider.execute(taskFor("build"), { signal: new AbortController().signal, onEvent: () => undefined });
    await provider.cancel("attempt-build-1");
    await execution;
    expect(captured?.aborted).toBe(true);
  });

  it("uses the last valid attempt when opencode repeats its final text", async () => {
    const later = { ...validAttemptResult, summary: "Later answer" } as AttemptResult;
    const stdout = [
      JSON.stringify({ type: "text", part: { messageID: "m1", text: JSON.stringify(validAttemptResult) } }),
      JSON.stringify({ type: "text", part: { messageID: "m2", text: JSON.stringify(validAttemptResult) } }),
      JSON.stringify({ type: "text", part: { messageID: "m3", text: JSON.stringify(later).slice(0, 100) } }),
      JSON.stringify({ type: "text", part: { messageID: "m3", text: JSON.stringify(later).slice(100) } }),
      JSON.stringify({ type: "step_finish", part: { cost: 0, tokens: { input: 1, output: 1 } } }),
    ].join("\n");
    const provider = new OpenCodeProvider({ executor: async () => ({ stdout, stderr: "" }) });
    const result = await provider.execute(taskFor("build"), { signal: new AbortController().signal, onEvent: () => undefined });
    expect(result).toEqual(later);
  });

  it("asks the executor to stop after the terminal step even if the CLI stays alive", async () => {
    const lines = [
      JSON.stringify({ type: "text", part: { messageID: "m1", text: JSON.stringify(validAttemptResult) } }),
      JSON.stringify({ type: "step_finish", part: { messageID: "m1", reason: "tool-calls" } }),
      JSON.stringify({ type: "text", part: { messageID: "m2", text: JSON.stringify(validAttemptResult) } }),
      JSON.stringify({ type: "step_finish", part: { messageID: "m2", reason: "stop", tokens: { input: 10, output: 5 }, cost: 0 } }),
    ];
    const stops: Array<boolean | void> = [];
    const provider = new OpenCodeProvider({
      executor: async (_args, options) => {
        for (const line of lines) stops.push(options.onStdoutLine?.(line));
        return { stdout: lines.join("\n"), stderr: "" };
      },
    });
    const events: unknown[] = [];
    const result = await provider.execute(taskFor("build"), {
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
    });
    expect(result).toEqual(validAttemptResult);
    expect(stops).toEqual([false, false, false, true]);
    expect(events).toContainEqual({ type: "usage", inputTokens: 10, outputTokens: 5, cost: 0 });
  });

  it("terminates the real CLI once the terminal step is complete instead of waiting on leftover background jobs", async () => {
    const workspace = await createTestWorkspace();
    const previousPath = process.env.PATH;
    try {
      const binDir = resolve(workspace.root, "bin");
      await mkdir(binDir, { recursive: true });
      const script = resolve(binDir, "opencode");
      const lines = [
        JSON.stringify({ type: "text", part: { messageID: "m1", text: JSON.stringify(validAttemptResult) } }),
        JSON.stringify({ type: "step_finish", part: { messageID: "m1", reason: "stop", cost: 0, tokens: { input: 10, output: 5 } } }),
      ].join("\n");
      await writeFile(script, `#!/usr/bin/env bash\ncat <<'EOF'\n${lines}\nEOF\nexec sleep 30\n`, { mode: 0o755 });
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;
      const provider = new OpenCodeProvider({});
      const started = Date.now();
      const result = await provider.execute(taskFor("build", { workspace_path: workspace.root }), {
        signal: new AbortController().signal,
        onEvent: () => undefined,
      });
      expect(result).toEqual(validAttemptResult);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      process.env.PATH = previousPath;
      await workspace.cleanup();
    }
  }, 10_000);

  it("reports an unavailable CLI without throwing from healthCheck", async () => {
    const provider = new OpenCodeProvider({ executor: async () => { throw new Error("missing"); } });
    expect(await provider.healthCheck()).toMatchObject({ status: "unavailable" });
  });

  it("allows honest capability overrides and a restricted agent option", async () => {
    let args: string[] = [];
    const provider = new OpenCodeProvider({
      model: "deepseek-v4.1-flash",
      agent: "factory-restricted",
      capabilities: { browser: false, webSearch: false },
      executor: async (received) => {
        args = received;
        return { stdout: streamFor(validAttemptResult as AttemptResult), stderr: "" };
      },
    });
    const descriptor = (await provider.discoverModels())[0]!;
    expect(descriptor.capabilities).toMatchObject({ browser: false, webSearch: false, webFetch: true });
    expect(provider.manifest().capabilities).toMatchObject({ tool_enforcement: "prompt" });
    await provider.execute(taskFor("build"), { signal: new AbortController().signal, onEvent: () => undefined });
    expect(args.slice(args.indexOf("--agent"), args.indexOf("--agent") + 2)).toEqual(["--agent", "factory-restricted"]);
  });

  it("turns a rate-limit answer into a coded, retryable failure", async () => {
    const stream = JSON.stringify({
      type: "error",
      error: { type: "provider.go-limit", message: "usage limit reached", status: 429, retryAfterMs: 3_454_000 },
    });
    const provider = new OpenCodeProvider({
      executor: async () => {
        const failure = Object.assign(new Error("Command failed: opencode run"), { code: 1, stdout: `${stream}\n`, stderr: "" });
        throw failure;
      },
    });
    const attempt = provider.execute(taskFor("build"), { signal: new AbortController().signal, onEvent: () => undefined });
    await expect(attempt).rejects.toMatchObject({
      code: "provider_rate_limited",
      retryable: true,
      details: { type: "provider.go-limit", status: 429, retryAfterMs: 3_454_000 },
    });
  });

  it("reports any other CLI failure with a stable code", async () => {
    const provider = new OpenCodeProvider({
      executor: async () => ({ stdout: JSON.stringify({ type: "error", error: { type: "provider.auth", message: "not signed in" } }), stderr: "" }),
    });
    await expect(provider.execute(taskFor("build"), { signal: new AbortController().signal, onEvent: () => undefined }))
      .rejects.toMatchObject({ code: "provider_execution_failed", retryable: false, details: { type: "provider.auth" } });
  });
});
