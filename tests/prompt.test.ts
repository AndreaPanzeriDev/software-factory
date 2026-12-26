import { describe, expect, it } from "vitest";
import { attemptPrompt, parseAttemptResult } from "../src/agents/prompt.js";
import { composeBuildPrompt } from "../src/build/skill-composition.js";
import { ATTEMPT_ENVELOPE, composeRolePrompt } from "../src/tasks/index.js";
import { taskFor } from "./helpers/agents.js";

const internal = { id: "factory-build", version: "1.0.0", prompt: "Implement the work item." };
const workItem = {
  issueNumber: 42,
  title: "Add CSV export",
  body: "Users need a CSV download on the orders page.",
  acceptanceCriteria: ["The orders page offers a CSV download", "The file has a header row"],
};

describe("composeRolePrompt", () => {
  it("gives the agent the work item, the context and the envelope it must return", () => {
    const composed = composeRolePrompt({
      title: "Factory build task",
      internal,
      vendored: [{ id: "mattpocock:tdd", version: "abc123", prompt: "Write the test first." }],
      constraints: ["Do not create commits."],
      outputContract: "result must contain implementation_summary.",
      workItem,
      context: ["Workspace: /tmp/run-1", "Base SHA: " + "a".repeat(40)],
    });

    expect(composed.prompt).toContain("## Work item");
    expect(composed.prompt).toContain("Issue #42 — Add CSV export");
    expect(composed.prompt).toContain("Users need a CSV download on the orders page.");
    expect(composed.prompt).toContain("1. The orders page offers a CSV download");
    expect(composed.prompt).toContain("2. The file has a header row");
    expect(composed.prompt).toContain("- Workspace: /tmp/run-1");
    expect(composed.prompt).toContain(ATTEMPT_ENVELOPE);
    expect(composed.prompt).toContain("`checks` and `findings` stay empty");
    expect(composed.prompt.indexOf("## Work item")).toBeLessThan(composed.prompt.indexOf("## Role contract"));
  });

  it("stays valid without a work item and reports unpublished issues and missing criteria", () => {
    const composed = composeRolePrompt({
      title: "Factory docs task",
      internal: { ...internal, id: "factory-docs-user" },
      vendored: [],
      constraints: [],
      outputContract: "result must follow the docs contract.",
      workItem: { issueNumber: null, title: "Bootstrap", body: "", acceptanceCriteria: [] },
    });
    expect(composed.prompt).toContain("Issue: (not published) — Bootstrap");
    expect(composed.prompt).toContain("(no description)");
    expect(composed.prompt).toContain("(none declared)");

    const withoutWorkItem = composeRolePrompt({
      title: "Factory intake task",
      internal: { ...internal, id: "factory-intake" },
      vendored: [],
      constraints: [],
      outputContract: "result must follow the intake contract.",
    });
    expect(withoutWorkItem.prompt).not.toContain("## Work item");
    expect(withoutWorkItem.prompt).not.toContain("## Context");
    expect(withoutWorkItem.prompt).toContain(ATTEMPT_ENVELOPE);
  });

  it("forwards the work item and the context through the build composition", () => {
    const composed = composeBuildPrompt({
      internal,
      vendored: [],
      constraints: [],
      outputContract: "result must contain implementation_summary.",
      workItem,
      context: ["Workspace: /tmp/run-1"],
    });
    expect(composed.prompt).toContain("Issue #42 — Add CSV export");
    expect(composed.prompt).toContain("- Workspace: /tmp/run-1");
    expect(composed.skills).toEqual([]);
  });

  it("injects the exact result schema of the role, enum values included", () => {
    const composed = composeRolePrompt({
      title: "Factory docs review task",
      internal: { ...internal, id: "factory-docs-review" },
      vendored: [],
      constraints: [],
      outputContract: "result must follow the docs_review contract.",
      resultSchemaFile: "docs-review-result.schema.json",
    });
    expect(composed.prompt).toContain("## Result contract");
    expect(composed.prompt).toContain("no field outside the schema");
    expect(composed.prompt).toContain('"Verification miss"');
    expect(composed.prompt).toContain('"changes_requested"');
  });

  it("gives the fallback prompt the result schema of the roles it serves", () => {
    const intake = attemptPrompt(taskFor("intake", { role: "intake" }));
    expect(intake).toContain('"title":"IntakeResult"');
    expect(intake).toContain("Your `result` object must satisfy this JSON Schema exactly");

    const build = attemptPrompt(taskFor("build"));
    expect(build).not.toContain("must satisfy this JSON Schema exactly");
  });
});

describe("parseAttemptResult", () => {
  const first = { schema_version: 1, attempt_id: "first", status: "completed", head_sha: "a".repeat(40), summary: "first" };
  const second = { schema_version: 1, attempt_id: "second", status: "completed", head_sha: "a".repeat(40), summary: "second" };

  it("extracts the last attempt JSON when the answer repeats it or is wrapped in prose", () => {
    expect(parseAttemptResult(`${JSON.stringify(first)}\n${JSON.stringify(second)}`, "OpenCode")).toMatchObject({ attempt_id: "second" });
    const prose = `Here is the result {not json}:\n\`\`\`json\n${JSON.stringify(first)}\n\`\`\`\n${JSON.stringify(second)}\nDone {also not json}`;
    expect(parseAttemptResult(prose, "OpenCode")).toMatchObject({ attempt_id: "second" });
    expect(parseAttemptResult(`{"note":"braces { inside } string","value":1}\n${JSON.stringify(second)}`, "OpenCode"))
      .toMatchObject({ attempt_id: "second" });
  });

  it("rejects text without a JSON object or with only invalid JSON", () => {
    expect(() => parseAttemptResult("no json here", "OpenCode")).toThrowError(expect.objectContaining({ code: "provider_output_invalid" }));
    expect(() => parseAttemptResult("{not valid json}", "OpenCode")).toThrowError(expect.objectContaining({ code: "provider_output_invalid" }));
  });
});
