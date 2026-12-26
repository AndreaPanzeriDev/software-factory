import type { RunRecord } from "../persistence/runs.js";

/** Logical factory stages. GitHub column names are mapped to these in `.factory/project.json`. */
export const PROJECT_STATUS = {
  backlog: "backlog",
  ready: "ready",
  inProgress: "in_progress",
  review: "review",
  done: "done",
} as const;

export type ProjectStatus = typeof PROJECT_STATUS[keyof typeof PROJECT_STATUS];

export type ProjectStatusColor = "GRAY" | "BLUE" | "GREEN" | "YELLOW" | "ORANGE" | "RED" | "PINK" | "PURPLE";

export interface ProjectStatusOption {
  status: ProjectStatus;
  name: string;
  color: ProjectStatusColor;
  description: string;
}

/** Default column names used when the factory has to create a missing column. */
export const PROJECT_STATUS_OPTIONS: readonly ProjectStatusOption[] = [
  { status: PROJECT_STATUS.backlog, name: "Backlog", color: "GRAY", description: "Tasks waiting to be selected" },
  { status: PROJECT_STATUS.ready, name: "Ready", color: "GREEN", description: "Tasks authorized for the software factory" },
  { status: PROJECT_STATUS.inProgress, name: "In Progress", color: "YELLOW", description: "This is actively being worked on" },
  { status: PROJECT_STATUS.review, name: "Review", color: "BLUE", description: "Production pull request awaiting end-user approval" },
  { status: PROJECT_STATUS.done, name: "Done", color: "PURPLE", description: "This has been completed" },
];

export const PROJECT_STATUS_ORDER: readonly ProjectStatus[] = PROJECT_STATUS_OPTIONS.map((option) => option.status);

export const PROJECT_STATUS_DEFAULT_NAMES: Readonly<Record<ProjectStatus, string>> = {
  [PROJECT_STATUS.backlog]: "Backlog",
  [PROJECT_STATUS.ready]: "Ready",
  [PROJECT_STATUS.inProgress]: "In Progress",
  [PROJECT_STATUS.review]: "Review",
  [PROJECT_STATUS.done]: "Done",
};

/** Legacy/default board labels accepted when a project predates explicit ID mapping. */
export const PROJECT_STATUS_ALIASES: Readonly<Record<string, ProjectStatus>> = {
  Todo: PROJECT_STATUS.ready,
  "To Do": PROJECT_STATUS.ready,
  "Pull Request": PROJECT_STATUS.review,
  "In review": PROJECT_STATUS.review,
  "In Review": PROJECT_STATUS.review,
};

export type StatusColumns = Record<ProjectStatus, string>;

export const PROJECT_STATUS_OPTION_BY_STATUS: Readonly<Record<ProjectStatus, ProjectStatusOption>> = {
  [PROJECT_STATUS.backlog]: PROJECT_STATUS_OPTIONS[0]!,
  [PROJECT_STATUS.ready]: PROJECT_STATUS_OPTIONS[1]!,
  [PROJECT_STATUS.inProgress]: PROJECT_STATUS_OPTIONS[2]!,
  [PROJECT_STATUS.review]: PROJECT_STATUS_OPTIONS[3]!,
  [PROJECT_STATUS.done]: PROJECT_STATUS_OPTIONS[4]!,
};

/** Names that may satisfy a stage when no explicit option-ID mapping is configured. */
export function statusColumnNameCandidates(status: ProjectStatus): string[] {
  return [
    PROJECT_STATUS_DEFAULT_NAMES[status],
    ...Object.entries(PROJECT_STATUS_ALIASES).filter(([, target]) => target === status).map(([name]) => name),
  ];
}

export function projectStatusSlug(status: ProjectStatus): string {
  return status.replace(/_/g, "-");
}

export function parseProjectStatus(value: string): ProjectStatus | null {
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  for (const status of PROJECT_STATUS_ORDER) {
    if (status === normalized) return status;
  }
  if (Object.prototype.hasOwnProperty.call(PROJECT_STATUS_ALIASES, value.trim())) {
    return PROJECT_STATUS_ALIASES[value.trim()]!;
  }
  for (const option of PROJECT_STATUS_OPTIONS) {
    if (option.name.toLowerCase() === value.trim().toLowerCase()) return option.status;
  }
  return null;
}

/**
 * Maps a GitHub project item to a logical factory stage. Explicit ID mappings win;
 * archived projects without mappings fall back to the default/legacy column names.
 */
export function resolveProjectItemStatus(
  item: { status?: string; statusOptionId?: string | null },
  statusColumns?: Partial<StatusColumns>,
): ProjectStatus | null {
  if (item.statusOptionId) {
    if (statusColumns) {
      for (const status of PROJECT_STATUS_ORDER) {
        const configured = statusColumns[status];
        if (configured && configured === item.statusOptionId) return status;
      }
      return null;
    }
  }
  const name = item.status?.trim();
  if (!name) return null;
  for (const status of PROJECT_STATUS_ORDER) {
    if (statusColumnNameCandidates(status).includes(name)) return status;
  }
  return null;
}

/**
 * Maps an active run to the board column it belongs in. Terminal failures and
 * cancellations return null so the card stays where the human can retry it.
 */
export function projectStatusForRun(run: Pick<RunRecord, "state" | "resumeState">): ProjectStatus | null {
  if (run.state === "done") return PROJECT_STATUS.done;
  if (run.state === "awaiting_master_merge") return PROJECT_STATUS.review;
  if (run.state === "failed" || run.state === "cancelled" || run.state === "preflight") return null;
  if (run.resumeState === "awaiting_master_merge") return PROJECT_STATUS.review;
  if (run.resumeState === "done") return PROJECT_STATUS.done;
  return PROJECT_STATUS.inProgress;
}
