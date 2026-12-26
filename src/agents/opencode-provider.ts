import { spawn } from "node:child_process";
import { FactoryError } from "../errors/factory-error.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { AdapterManifest, AgentExecutionOptions, AgentProvider, HealthResult, ModelDescriptor } from "./provider.js";
import { attemptPrompt, parseAttemptResult } from "./prompt.js";

const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;

export type OpenCodeExecutor = (
  args: string[],
  options: {
    cwd: string;
    signal?: AbortSignal;
    timeout?: number;
    /** Called for each complete stdout line; returning true terminates the CLI early. */
    onStdoutLine?: (line: string) => boolean | void;
  },
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecutor: OpenCodeExecutor = (args, options) => new Promise((resolve, reject) => {
  const child = spawn("opencode", args, {
    cwd: options.cwd,
    stdio: ["ignore", "pipe", "pipe"],
    ...(options.signal ? { signal: options.signal } : {}),
  });
  let stdout = "";
  let stderr = "";
  let pending = "";
  let stopped = false;
  let timedOut = false;
  let bufferExceeded = false;
  let settled = false;
  let killTimer: NodeJS.Timeout | undefined;

  const terminate = (): void => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 2_000);
    killTimer.unref?.();
  };
  const timer = options.timeout
    ? setTimeout(() => {
        timedOut = true;
        terminate();
      }, options.timeout)
    : undefined;
  timer?.unref?.();

  const settle = (action: () => void): void => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    action();
  };
  const excessOutput = (): boolean => Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > MAX_OUTPUT_BYTES;

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    if (excessOutput()) {
      bufferExceeded = true;
      terminate();
      return;
    }
    pending += chunk;
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (options.onStdoutLine?.(line) === true) {
        stopped = true;
        terminate();
        return;
      }
      newline = pending.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
    if (excessOutput()) {
      bufferExceeded = true;
      terminate();
    }
  });
  child.on("error", (error) => {
    settle(() => reject(Object.assign(error, { stdout, stderr })));
  });
  child.on("close", (code, signal) => {
    if (settled) return;
    if (stopped) {
      settle(() => resolve({ stdout, stderr }));
      return;
    }
    if (timedOut) {
      settle(() => reject(Object.assign(new Error(`opencode command timed out after ${options.timeout}ms`), {
        code: "ETIMEDOUT",
        killed: true,
        signal,
        stdout,
        stderr,
      })));
      return;
    }
    if (bufferExceeded) {
      settle(() => reject(Object.assign(new Error("opencode output exceeded maxBuffer"), {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        stdout,
        stderr,
      })));
      return;
    }
    if (code !== 0) {
      settle(() => reject(Object.assign(new Error(`Command failed: opencode ${args.join(" ")}`), {
        code,
        signal,
        killed: false,
        stdout,
        stderr,
      })));
      return;
    }
    settle(() => resolve({ stdout, stderr }));
  });
});

/** A final step (not a tool-call continuation) means the answer is complete even if CLI cleanup lags. */
function isTerminalStepLine(line: string): boolean {
  try {
    const event = JSON.parse(line) as { type?: string; part?: { reason?: string } };
    return event.type === "step_finish" && event.part?.reason !== "tool-calls";
  } catch {
    return false;
  }
}

const capabilities: ModelDescriptor["capabilities"] = {
  reasoning: "high",
  structuredOutput: true,
  toolUse: true,
  shell: true,
  repositoryEditing: true,
  browser: true,
  streaming: true,
  webSearch: true,
  webFetch: true,
};

export class OpenCodeProvider implements AgentProvider {
  private readonly controllers = new Map<string, AbortController>();

  constructor(
    private readonly options: {
      model?: string;
      cwd?: string;
      executor?: OpenCodeExecutor;
      /** OpenCode agent name; a restricted custom agent is how a project narrows the CLI tools. */
      agent?: string;
      /** Honest capability overrides when the local setup lacks browser or web tools. */
      capabilities?: Partial<ModelDescriptor["capabilities"]>;
    } = {},
  ) {}

  manifest(): AdapterManifest {
    return {
      id: "opencode",
      version: "1.0.0",
      // The CLI keeps its own tools; the Core can verify writes and outputs but not reads.
      capabilities: { github_write: false, tool_enforcement: "prompt" },
    };
  }

  async discoverModels(): Promise<ModelDescriptor[]> {
    return [{
      provider: "opencode-go",
      model: this.options.model ?? "kimi-k3.1-pro",
      capabilities: { ...capabilities, ...(this.options.capabilities ?? {}) },
    }];
  }

  async healthCheck(): Promise<HealthResult> {
    try {
      await this.executor()(["--version"], { cwd: this.options.cwd ?? process.cwd(), timeout: 10_000 });
      return { status: "healthy", checks: [{ id: "opencode_cli", status: "passed" }] };
    } catch (error) {
      return { status: "unavailable", checks: [{ id: "opencode_cli", status: "failed", detail: error instanceof Error ? error.message : String(error) }] };
    }
  }

  async execute(task: TaskEnvelope, options: AgentExecutionOptions): Promise<AttemptResult> {
    const model = this.options.model ?? "kimi-k3.1-pro";
    const controller = new AbortController();
    this.controllers.set(task.attempt_id, controller);
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      const modelArg = model.includes("/") ? model : `opencode-go/${model}`;
      const args = [
        "run", "--format", "json", "--model", modelArg,
        ...(this.options.agent ? ["--agent", this.options.agent] : []),
        "--title", `Factory ${task.run_id}`, "--archived", task.prompt ?? attemptPrompt(task),
      ];
      let stdout = "";
      let stderr = "";
      try {
        const output = await this.executor()(args, {
          cwd: task.workspace_path,
          signal,
          ...(task.budget.max_seconds ? { timeout: task.budget.max_seconds * 1000 } : {}),
          onStdoutLine: isTerminalStepLine,
        });
        stdout = output.stdout;
        stderr = output.stderr;
      } catch (error) {
        const failure = error as { stdout?: string; stderr?: string; message?: string };
        throw openCodeFailure(failure.stdout ?? "", failure.stderr ?? failure.message ?? String(error), error);
      }

      const textParts: Array<{ messageId?: string; text: string }> = [];
      let failure: OpenCodeFailure | undefined;
      for (const line of stdout.split("\n").filter(Boolean)) {
        let event: any;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.type === "text" && typeof event.part?.text === "string") {
          textParts.push({
            ...(typeof event.part.messageID === "string" ? { messageId: event.part.messageID } : {}),
            text: event.part.text,
          });
        }
        if (event.type === "step_finish" && event.part?.tokens) {
          options.onEvent({
            type: "usage",
            inputTokens: event.part.tokens.input,
            outputTokens: event.part.tokens.output,
            cost: event.part.cost,
          });
        }
        if (event.type === "error") failure = event.error ?? {};
      }
      if (failure) throw openCodeFailure("", `OpenCode reported an error: ${failure.message ?? "unknown"}`, undefined, failure);
      if (textParts.length === 0) throw new FactoryError({ code: "provider_output_empty", message: `OpenCode returned no text: ${stderr}` });
      const messages: Array<{ messageId?: string; text: string }> = [];
      for (const part of textParts) {
        const previous = messages[messages.length - 1];
        if (part.messageId && previous?.messageId === part.messageId) previous.text += part.text;
        else messages.push({ ...(part.messageId ? { messageId: part.messageId } : {}), text: part.text });
      }
      let lastError: unknown;
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        try {
          return parseAttemptResult(messages[index]!.text, "OpenCode");
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError;
    } finally {
      this.controllers.delete(task.attempt_id);
    }
  }

  async cancel(attemptId: string): Promise<void> {
    this.controllers.get(attemptId)?.abort();
  }

  private executor(): OpenCodeExecutor {
    return this.options.executor ?? defaultExecutor;
  }
}

interface OpenCodeFailure {
  type?: string;
  message?: string;
  status?: number;
  retryAfterMs?: number;
}

/** Turns a CLI failure into a coded factory error, keeping the rate-limit case distinguishable and retryable. */
function openCodeFailure(stdout: string, detail: string, cause?: unknown, reported?: OpenCodeFailure): FactoryError {
  let failure = reported;
  if (!failure) {
    for (const line of stdout.split("\n").filter(Boolean)) {
      try {
        const event = JSON.parse(line) as { type?: string; error?: OpenCodeFailure };
        if (event.type === "error" && event.error) failure = event.error;
      } catch {
        // a line that is not an event is not an error report
      }
    }
  }
  const limited = failure?.status === 429 || /limit/i.test(failure?.type ?? "") || /usage limit/i.test(detail);
  return new FactoryError({
    code: limited ? "provider_rate_limited" : "provider_execution_failed",
    message: `OpenCode failed: ${failure?.message ?? detail.slice(0, 500) ?? "unknown"}`,
    retryable: limited,
    details: {
      ...(failure?.type ? { type: failure.type } : {}),
      ...(failure?.status === undefined ? {} : { status: failure.status }),
      ...(failure?.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
    },
    ...(cause === undefined ? {} : { cause }),
  });
}
