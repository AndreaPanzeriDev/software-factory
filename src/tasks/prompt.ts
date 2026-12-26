import { resultSchemaContract } from "../contracts/role-schemas.js";

export interface RolePromptInput {
  title: string;
  internal: { id: string; version: string; prompt: string };
  vendored: Array<{ id: string; version: string; prompt: string }>;
  constraints: string[];
  outputContract: string;
  /** The approved work item the role works on. Without it an agent cannot know what to do. */
  workItem?: { issueNumber: number | null; title: string; body: string; acceptanceCriteria: string[] };
  /** Factual context lines: workspace, SHAs, scratch directory, preview URL. */
  context?: string[];
  /** Schema file of the role result, injected verbatim so the agent sees the exact contract. */
  resultSchemaFile?: string;
}

export interface ComposedPrompt {
  prompt: string;
  skills: string[];
}

/** The envelope every role must return. It mirrors `attempt-result.schema.json`, so a wrong shape is never a surprise. */
export const ATTEMPT_ENVELOPE = [
  "## Attempt envelope (every factory role)",
  "",
  "Return exactly one JSON object, without markdown and without commentary around it.",
  "",
  "Required top-level fields:",
  "- schema_version: 1",
  "- attempt_id: the id named in the output contract",
  "- status: \"completed\" when you finished the role; \"needs_input\" when a human decision is required and the role allows questions; other values stop or bounce the run",
  "- head_sha: the SHA named in the output contract",
  "- summary: one short sentence",
  "- artifacts: []",
  "- checks: []",
  "- findings: []",
  "- uncertainties: list of non-empty strings, [] when you have none",
  "- remaining_work: list of non-empty strings, [] when you have none",
  "- questions: REQUIRED only when status is \"needs_input\" (1 to 20 items); omit it otherwise",
  "- result: the role-specific object described in the output contract (required for completed; omit when status is needs_input)",
  "",
  "Rules:",
  "- When status is \"needs_input\", every `questions` entry has `question` (string), and optional `context`, `recommended_answer` (what you recommend the user approve), and `options` (short suggested choices). Look up facts yourself first: ask the human only for decisions. The Core parks the run in `waiting_input` and resumes this lane with your previous context and the user's answers.",
  "- `checks` and `findings` stay empty: the Core records them itself from your `result`. An entry with a different shape fails the whole attempt.",
  "- `artifacts` stays empty unless the output contract asks for evidence. Each artifact needs id, type (test_log | screenshot | document | diagram | report | source | other), uri, sha256 (64 hexadecimal characters of the file), head_sha, media_type, privacy (local | review_required | publishable) and metadata (an object).",
  "- No other top-level field is accepted (never add a `prompt` or extra metadata field at the top level).",
  "- Stop every server, browser or background process you start before returning; do not leave background jobs running.",
  "- Put what you could not verify in `uncertainties` and what is left in `remaining_work`; never invent facts to fill them.",
].join("\n");

function workItemSection(workItem: RolePromptInput["workItem"]): string[] {
  if (!workItem) return [];
  const criteria = workItem.acceptanceCriteria.length > 0
    ? workItem.acceptanceCriteria.map((criterion, index) => `${index + 1}. ${criterion}`)
    : ["(none declared)"];
  return [
    "## Work item",
    "",
    `${workItem.issueNumber === null ? "Issue: (not published)" : `Issue #${workItem.issueNumber}`} — ${workItem.title}`,
    "",
    workItem.body.trim() || "(no description)",
    "",
    "### Acceptance criteria",
    "",
    ...criteria,
    "",
  ];
}

/** Builds the single instruction handed to a provider for one role. */
export function composeRolePrompt(input: RolePromptInput): ComposedPrompt {
  const sections: string[] = [`# ${input.title}`, ""];
  sections.push(...workItemSection(input.workItem));
  if (input.context && input.context.length > 0) {
    sections.push("## Context", "", ...input.context.map((line) => `- ${line}`), "");
  }
  sections.push(
    `## Role contract — ${input.internal.id} (${input.internal.version})`,
    input.internal.prompt.trim(),
  );
  for (const skill of input.vendored) {
    sections.push("", `## Method — ${skill.id} (${skill.version})`, skill.prompt.trim());
  }
  sections.push("", "## Constraints", ...input.constraints.map((constraint) => `- ${constraint}`));
  sections.push("", "## Output contract", input.outputContract.trim());
  if (input.resultSchemaFile) {
    sections.push("", "## Result contract", ...resultSchemaContract(input.resultSchemaFile));
  }
  sections.push("", ATTEMPT_ENVELOPE);
  return {
    prompt: `${sections.join("\n")}\n`,
    skills: input.vendored.map((skill) => skill.id),
  };
}
