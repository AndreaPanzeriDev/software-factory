import { FactoryError } from "../errors/factory-error.js";
import {
  PROJECT_STATUS_OPTION_BY_STATUS,
  PROJECT_STATUS_ORDER,
  statusColumnNameCandidates,
  type ProjectStatus,
  type StatusColumns,
} from "../projects/project-status.js";
import type { CommandRunner } from "./command-runner.js";

export async function ghAuthScopes(runner: CommandRunner): Promise<{ loggedIn: boolean; scopes: string[]; hasProjectScope: boolean }> {
  const status = await runner.run("gh", ["auth", "status"], { timeoutMs: 30_000 });
  if (status.code !== 0) return { loggedIn: false, scopes: [], hasProjectScope: false };
  const text = `${status.stdout}\n${status.stderr}`;
  const match = text.match(/Token scopes:\s*(.+)/);
  const scopes = match
    ? match[1]!.split(",").map((scope) => scope.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean)
    : [];
  return { loggedIn: true, scopes, hasProjectScope: scopes.includes("project") };
}

export async function runGhGraphql<T>(
  runner: CommandRunner,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const result = await runner.run("gh", ["api", "graphql", "--input", "-"], {
    input: JSON.stringify({ query, variables }),
    timeoutMs: 120_000,
  });
  if (result.code !== 0) {
    throw new FactoryError({
      code: "gh_graphql_failed",
      message: result.stderr.trim() || result.stdout.trim() || "gh api graphql failed",
      details: { code: result.code },
    });
  }
  let body: { data?: T; errors?: Array<{ message: string }> };
  try {
    body = JSON.parse(result.stdout) as { data?: T; errors?: Array<{ message: string }> };
  } catch (error) {
    throw new FactoryError({ code: "gh_graphql_failed", message: "Unexpected GraphQL JSON output", cause: error });
  }
  if (body.errors?.length) {
    throw new FactoryError({
      code: "gh_graphql_failed",
      message: body.errors.map((entry) => entry.message).join("; "),
      details: { errors: body.errors },
    });
  }
  if (!body.data) {
    throw new FactoryError({ code: "gh_graphql_failed", message: "GitHub returned no data" });
  }
  return body.data;
}

export async function verifyProjectReadAccess(runner: CommandRunner): Promise<boolean> {
  const data = await runGhGraphql<{ viewer: { projectsV2: { totalCount: number } } }>(
    runner,
    "query { viewer { projectsV2(first: 1) { totalCount } } }",
  );
  return Boolean(data.viewer);
}

export interface RepositoryAccessInfo {
  defaultBranch: string;
  viewerPermission: string;
}

export async function ensureRepositoryAccess(
  runner: CommandRunner,
  repository: string,
): Promise<RepositoryAccessInfo> {
  const result = await runner.run("gh", ["repo", "view", repository, "--json", "viewerPermission,defaultBranchRef"], {
    timeoutMs: 60_000,
  });
  if (result.code !== 0) {
    throw new FactoryError({
      code: "onboard_repo_access_failed",
      message: `Unable to inspect GitHub repository ${repository}: ${result.stderr.trim()}`,
    });
  }
  const data = JSON.parse(result.stdout) as { viewerPermission?: string; defaultBranchRef?: { name?: string } | null };
  const permission = data.viewerPermission ?? "";
  if (!["ADMIN", "MAINTAIN", "WRITE"].includes(permission)) {
    throw new FactoryError({
      code: "onboard_repo_write_required",
      message: `Write permission on ${repository} is required (current permission: ${permission || "unknown"})`,
    });
  }
  const defaultBranch = data.defaultBranchRef?.name;
  if (!defaultBranch) {
    throw new FactoryError({
      code: "onboard_default_branch_missing",
      message: `Repository ${repository} has no default branch`,
    });
  }
  return { defaultBranch, viewerPermission: permission };
}

interface ProjectNode {
  id: string;
  number: number;
  title: string;
  closed: boolean;
  fields: {
    nodes: Array<{
      id?: string;
      name?: string;
      options?: Array<{ id: string; name: string; color: string; description: string }>;
    }>;
  };
}

async function getProject(runner: CommandRunner, owner: string, number: number): Promise<ProjectNode> {
  const data = await runGhGraphql<{ repositoryOwner: { projectV2: ProjectNode | null } | null }>(
    runner,
    "query($owner:String!,$number:Int!){repositoryOwner(login:$owner){... on User { projectV2(number:$number){id number title closed fields(first:50){nodes{... on ProjectV2SingleSelectField{id name options{id name color description}}}}}} ... on Organization { projectV2(number:$number){id number title closed fields(first:50){nodes{... on ProjectV2SingleSelectField{id name options{id name color description}}}}}} }}",
    { owner, number },
  );
  const project = data.repositoryOwner?.projectV2;
  if (!project) {
    throw new FactoryError({ code: "onboard_project_not_found", message: `GitHub Project #${number} not found for owner ${owner}` });
  }
  if (project.closed) {
    throw new FactoryError({
      code: "onboard_project_closed",
      message: `GitHub Project #${number} (${project.title}) is closed; reopen it or choose an open Project`,
    });
  }
  return project;
}

export async function listOpenProjects(runner: CommandRunner, owner: string): Promise<Array<{ number: number; title: string }>> {
  const result = await runner.run("gh", ["project", "list", "--owner", owner, "--limit", "100", "--format", "json"], {
    timeoutMs: 60_000,
  });
  if (result.code !== 0) {
    throw new FactoryError({
      code: "onboard_project_list_failed",
      message: `Unable to list GitHub Projects for ${owner}: ${result.stderr.trim()}`,
    });
  }
  const parsed = JSON.parse(result.stdout) as { projects?: Array<{ number: number; title: string }> } | Array<{ number: number; title: string }>;
  const projects = Array.isArray(parsed) ? parsed : parsed.projects ?? [];
  return projects.map((project) => ({ number: project.number, title: project.title }));
}

export function parseCreatedProjectNumber(stdout: string): number {
  try {
    const parsed = JSON.parse(stdout) as { number?: number };
    if (typeof parsed.number === "number" && Number.isInteger(parsed.number) && parsed.number > 0) return parsed.number;
  } catch {
    // Fall back to URL parsing below.
  }
  const urlMatch = stdout.match(/projects\/(\d+)/) ?? stdout.match(/\b(\d+)\b/);
  if (!urlMatch) {
    throw new FactoryError({ code: "onboard_project_create_failed", message: `Could not determine new Project number from: ${stdout}` });
  }
  return Number(urlMatch[1]);
}

interface ExistingStatusOption {
  id: string;
  name: string;
  color: string;
  description: string;
}

interface StatusOptionInput {
  id?: string;
  name: string;
  color: string;
  description: string;
}

export interface StatusColumnPrompter {
  select(promptText: string, choices: Array<{ value: string; label: string }>): Promise<string>;
  input(question: string, defaultValue?: string): Promise<string>;
}

export interface EnsureStatusColumnsInput {
  /** Explicit stage overrides from CLI flags (option ID or Status column name). */
  overrides?: Partial<Record<ProjectStatus, string>>;
  /** Mapping saved in `.factory/project.json`; reused when its option ID still exists. */
  existingMapping?: Partial<StatusColumns>;
  interactive: boolean;
  prompt?: StatusColumnPrompter;
}

function statusOptions(project: ProjectNode, number: number): {
  fieldId: string;
  existing: ExistingStatusOption[];
} {
  const statusField = project.fields.nodes.find((field) => field.name === "Status" && field.options);
  if (!statusField?.id || !statusField.options) {
    throw new FactoryError({
      code: "project_status_field_missing",
      message: `GitHub Project #${number} has no Status single-select field. Add a Status field on GitHub or choose another Project.`,
    });
  }
  return {
    fieldId: statusField.id,
    existing: statusField.options.map((option) => ({
      id: option.id,
      name: option.name,
      color: option.color,
      description: option.description ?? "",
    })),
  };
}

/**
 * Maps the five factory stages to the actual options of the user's Project Status
 * field, preserving every existing option ID/name/color/order. Missing columns are
 * created (after asking for their name interactively) with the factory defaults.
 */
export async function ensureStatusColumns(
  runner: CommandRunner,
  owner: string,
  number: number,
  input: EnsureStatusColumnsInput,
): Promise<StatusColumns> {
  let project = await getProject(runner, owner, number);
  let field = statusOptions(project, number);
  const existing = field.existing;
  const assignedIds = new Set<string>();
  const selected = new Map<ProjectStatus, { id?: string; name: string }>();
  const newOptions: StatusOptionInput[] = [];

  const claimExisting = (stage: ProjectStatus, option: ExistingStatusOption): void => {
    if (assignedIds.has(option.id)) {
      throw new FactoryError({
        code: "onboard_status_columns_duplicate",
        message: `GitHub Status column "${option.name}" cannot be mapped to more than one factory stage`,
        details: { stage, optionId: option.id, optionName: option.name },
      });
    }
    assignedIds.add(option.id);
    selected.set(stage, { id: option.id, name: option.name });
  };

  const scheduleNew = (stage: ProjectStatus, rawName: string): void => {
    const name = rawName.trim();
    if (!name) {
      throw new FactoryError({
        code: "onboard_status_column_name_missing",
        message: `The new "${stage}" column needs a name`,
        details: { stage },
      });
    }
    if (existing.some((option) => option.name.toLowerCase() === name.toLowerCase())
      || newOptions.some((option) => option.name.toLowerCase() === name.toLowerCase())) {
      throw new FactoryError({
        code: "onboard_status_column_name_conflict",
        message: `A GitHub Status column named "${name}" already exists; choose it instead of creating a new one`,
        details: { stage, name },
      });
    }
    const defaults = PROJECT_STATUS_OPTION_BY_STATUS[stage];
    newOptions.push({ name, color: defaults.color, description: defaults.description });
    selected.set(stage, { name });
  };

  for (const stage of PROJECT_STATUS_ORDER) {
    const defaultName = PROJECT_STATUS_OPTION_BY_STATUS[stage].name;
    const override = input.overrides?.[stage]?.trim();
    if (override) {
      const match = existing.find((option) => option.id === override)
        ?? existing.find((option) => option.name === override);
      if (match) {
        claimExisting(stage, match);
        continue;
      }
      scheduleNew(stage, override);
      continue;
    }
    const savedId = input.existingMapping?.[stage];
    if (savedId) {
      const saved = existing.find((option) => option.id === savedId);
      if (saved) {
        claimExisting(stage, saved);
        continue;
      }
    }

    if (input.interactive) {
      if (!input.prompt) {
        throw new FactoryError({
          code: "onboard_interactive_required",
          message: "Interactive onboarding needs a prompt for mapping GitHub Status columns",
        });
      }
      const unassigned = existing.filter((option) => !assignedIds.has(option.id));
      const choices = [
        ...unassigned.map((option) => ({
          value: `id:${option.id}`,
          label: `${option.name} (${option.id})`,
        })),
        { value: "new", label: `Create a new column (default name: ${defaultName})` },
      ];
      const choice = await input.prompt.select(
        `Which GitHub Project Status column should be used for the factory stage "${stage}"?`,
        choices,
      );
      if (choice === "new") {
        const entered = await input.prompt.input(
          `Name for the new ${stage} column (press Enter for the default)`,
          defaultName,
        );
        scheduleNew(stage, entered.trim() || defaultName);
        continue;
      }
      const selectedOption = existing.find((option) => option.id === choice || `id:${option.id}` === choice);
      if (!selectedOption) {
        throw new FactoryError({
          code: "onboard_status_column_invalid",
          message: `Unknown Status column selection for stage ${stage}: ${choice}`,
          details: { stage, choice },
        });
      }
      claimExisting(stage, selectedOption);
      continue;
    }

    let matched: ExistingStatusOption | undefined;
    for (const candidate of statusColumnNameCandidates(stage)) {
      const option = existing.find((entry) => !assignedIds.has(entry.id) && entry.name === candidate);
      if (option) {
        matched = option;
        break;
      }
    }
    if (matched) {
      claimExisting(stage, matched);
      continue;
    }
    scheduleNew(stage, defaultName);
  }

  if (newOptions.length > 0) {
    const targetOptions: StatusOptionInput[] = [
      ...existing.map((option) => ({
        id: option.id,
        name: option.name,
        color: option.color,
        description: option.description,
      })),
      ...newOptions,
    ];
    await runGhGraphql(
      runner,
      "mutation($fieldId:ID!,$options:[ProjectV2SingleSelectFieldOptionInput!]!){updateProjectV2Field(input:{fieldId:$fieldId,singleSelectOptions:$options}){projectV2Field{... on ProjectV2SingleSelectField{id options{id name}}}}}",
      { fieldId: field.fieldId, options: targetOptions },
    );
    project = await getProject(runner, owner, number);
    field = statusOptions(project, number);
    for (const [stage, choice] of selected) {
      if (choice.id) continue;
      const created = field.existing.find((option) => option.name === choice.name);
      if (!created?.id) {
        throw new FactoryError({
          code: "onboard_status_column_create_failed",
          message: `GitHub did not return the new "${choice.name}" Status column`,
          details: { stage, name: choice.name },
        });
      }
      if (assignedIds.has(created.id)) {
        throw new FactoryError({
          code: "onboard_status_columns_duplicate",
          message: `GitHub returned the same Status option for multiple factory stages`,
          details: { stage, optionId: created.id, optionName: created.name },
        });
      }
      assignedIds.add(created.id);
      selected.set(stage, { id: created.id, name: created.name });
    }
  }

  const mapping = {} as StatusColumns;
  for (const stage of PROJECT_STATUS_ORDER) {
    const id = selected.get(stage)?.id;
    if (!id) {
      throw new FactoryError({
        code: "onboard_status_column_missing",
        message: `No GitHub Status column was mapped for the factory stage ${stage}`,
        details: { stage },
      });
    }
    mapping[stage] = id;
  }
  return mapping;
}

export async function resolveGitHubProject(
  runner: CommandRunner,
  input: { owner: string; projectNumber?: number; title: string; nonInteractive: boolean },
  select?: (promptText: string, choices: Array<{ value: string; label: string }>) => Promise<string>,
  confirmCreate?: (title: string) => Promise<boolean>,
): Promise<number> {
  if (input.projectNumber !== undefined) return input.projectNumber;

  const openProjects = await listOpenProjects(runner, input.owner);
  if (!input.nonInteractive && select) {
    const choices = [
      ...openProjects.map((project) => ({ value: String(project.number), label: `#${project.number} — ${project.title}` })),
      { value: "new", label: `Create new Project "${input.title}"` },
    ];
    const selected = await select("Select an open GitHub Project", choices);
    if (selected !== "new") return Number(selected);
  } else {
    const exact = openProjects.find((project) => project.title === input.title);
    if (exact) return exact.number;
  }

  if (confirmCreate && !(await confirmCreate(input.title))) {
    throw new FactoryError({ code: "onboard_project_create_declined", message: "GitHub Project creation was cancelled" });
  }
  const result = await runner.run(
    "gh",
    ["project", "create", "--owner", input.owner, "--title", input.title, "--format", "json"],
    { timeoutMs: 120_000 },
  );
  if (result.code !== 0) {
    throw new FactoryError({
      code: "onboard_project_create_failed",
      message: result.stderr.trim() || "gh project create failed",
    });
  }
  return parseCreatedProjectNumber(result.stdout);
}
