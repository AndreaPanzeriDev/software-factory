import { open, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { ensureFactoryHome } from "../paths.js";
import { FactoryError } from "../errors/factory-error.js";
import { openFactoryDatabase } from "../persistence/database.js";
import { RunRepository } from "../persistence/runs.js";
import { WorkflowService } from "../workflow/service.js";
import { loadProjectConfiguration, type LoadedProjectConfig } from "../config/load.js";

export interface CliRuntime {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** Input stream for long-lived stdio commands; defaults to process.stdin. */
  stdin?: NodeJS.ReadableStream;
  fetch?: typeof fetch;
  /** Optional cancellation signal used by tests embedding long-lived CLI commands. */
  abortSignal?: AbortSignal;
}

export interface CliContext {
  runtime: CliRuntime;
  paths: Awaited<ReturnType<typeof ensureFactoryHome>>;
  database: ReturnType<typeof openFactoryDatabase>;
  repository: RunRepository;
  workflow: WorkflowService;
  release: () => Promise<void>;
}

export async function openCliContext(runtime: CliRuntime, options: { lock?: boolean } = {}): Promise<CliContext> {
  const paths = await ensureFactoryHome(runtime.env);
  const lockPath = resolve(paths.root, "core.lock");
  // Long-lived HTTP servers open without the exclusive Core lock; workers and run
  // commands acquire it only for the duration of their pass/command.
  const lock = options.lock === false ? null : await acquireCoreLock(lockPath);
  try {
    const database = openFactoryDatabase(paths.database);
    const repository = new RunRepository(database);
    if (lock) repository.recoverInterruptedAttempts();
    return {
      runtime,
      paths,
      database,
      repository,
      workflow: new WorkflowService(repository),
      release: async () => {
        if (lock) {
          await lock.close();
          await rm(lockPath, { force: true });
        }
      },
    };
  } catch (error) {
    if (lock) {
      await lock.close();
      await rm(lockPath, { force: true });
    }
    throw error;
  }
}

async function acquireCoreLock(lockPath: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const lock = await open(lockPath, "wx");
      await lock.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
      return lock;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt === 1 || !(await isStaleLock(lockPath))) {
        throw new FactoryError({ code: "factory_locked", message: `Another Core process is using this factory home: ${lockPath}` });
      }
      await rm(lockPath, { force: true });
    }
  }
  throw new FactoryError({ code: "factory_locked", message: `Unable to acquire Core lock: ${lockPath}` });
}

async function isStaleLock(lockPath: string): Promise<boolean> {
  try {
    const { readFile } = await import("node:fs/promises");
    const record = JSON.parse(await readFile(lockPath, "utf8")) as { pid?: number };
    if (!record.pid) return true;
    try {
      process.kill(record.pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  } catch {
    return true;
  }
}

export async function loadConfig(runtime: CliRuntime): Promise<LoadedProjectConfig & { projectConfigPath: string; localConfigPath?: string }> {
  return loadProjectConfiguration({ projectRoot: runtime.cwd });
}

export function projectRoot(runtime: CliRuntime): string {
  return resolve(runtime.cwd);
}
