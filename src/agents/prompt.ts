import { FactoryError } from "../errors/factory-error.js";
import type { AttemptResult } from "../contracts/generated/attempt-result.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import { resultSchemaContract } from "../contracts/role-schemas.js";

/** Role schemas an agent must satisfy when no lane composed a dedicated prompt. */
const ROLE_RESULT_SCHEMAS: Partial<Record<TaskEnvelope["role"], string>> = {
  intake: "intake-result.schema.json",
  plan: "plan-result.schema.json",
  docs_research: "research-result.schema.json",
};

/** Prompt used when the Core did not compose a role-specific prompt. */
export function attemptPrompt(task: TaskEnvelope): string {
  const schema = ROLE_RESULT_SCHEMAS[task.role];
  return [
    "Execute exactly one factory attempt. Do not create commits, pull requests, issues or merges.",
    "Do not modify files outside the assigned workspace. Return only one JSON object, without markdown.",
    "Required fields: schema_version=1, attempt_id, status, head_sha, summary, artifacts, checks, findings, uncertainties, remaining_work.",
    "status must be completed. Set artifacts=[], checks=[], findings=[], uncertainties=[], remaining_work=[] exactly; do not add check or finding objects. Use a short nonempty summary.",
    ...(schema ? resultSchemaContract(schema) : []),
    `attempt_id: ${task.attempt_id}`,
    `head_sha: ${task.base_sha}`,
    `role: ${task.role}`,
    `work_item: ${JSON.stringify(task.work_item)}`,
  ].join("\n");
}

/** Extracts the attempt JSON object from a model answer that may be wrapped in prose or a code fence. */
export function parseAttemptResult(text: string, provider: string): AttemptResult {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
  const objects = extractJsonObjects(trimmed);
  if (objects.length === 0) {
    throw new FactoryError({ code: "provider_output_invalid", message: `${provider} output does not contain a JSON object` });
  }
  const parsed: unknown[] = [];
  let lastError: unknown;
  for (const object of objects) {
    try {
      parsed.push(JSON.parse(object) as unknown);
    } catch (error) {
      lastError = error;
    }
  }
  if (parsed.length === 0) {
    throw new FactoryError({ code: "provider_output_invalid", message: `${provider} output is not valid JSON`, cause: lastError });
  }
  for (let index = parsed.length - 1; index >= 0; index -= 1) {
    if (looksLikeAttemptResult(parsed[index])) return parsed[index] as AttemptResult;
  }
  return parsed[parsed.length - 1] as AttemptResult;
}

/** Finds complete top-level JSON objects without being fooled by braces inside strings. */
function extractJsonObjects(text: string): string[] {
  const objects: string[] = [];
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("{", index);
    if (start < 0) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let cursor = start; cursor < text.length; cursor += 1) {
      const char = text[cursor]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === "\"") inString = false;
        continue;
      }
      if (char === "\"") inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          end = cursor;
          break;
        }
      }
    }
    if (end === -1) {
      index = start + 1;
      continue;
    }
    objects.push(text.slice(start, end + 1));
    index = end + 1;
  }
  return objects;
}

function looksLikeAttemptResult(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.schema_version === "number"
    && typeof record.attempt_id === "string"
    && typeof record.status === "string";
}
