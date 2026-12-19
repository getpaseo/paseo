import { encodeFilePathForPathSegment } from "@/utils/host-routes";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

/**
 * Search params that name a workspace tab in the web URL: `?agent=<id>`, `?terminal=<id>` or
 * `?file=<encoded path>`. A param and its value form the `kind:payload` open intent that
 * `parseWorkspaceOpenIntent` reads.
 */
export const WORKSPACE_TAB_PARAM_KINDS = ["agent", "terminal", "file"] as const;

type WorkspaceTabParamKind = (typeof WORKSPACE_TAB_PARAM_KINDS)[number];

export type WorkspaceTabParams = Record<WorkspaceTabParamKind, string | undefined>;

function isWorkspaceTabParamKind(value: string): value is WorkspaceTabParamKind {
  return (WORKSPACE_TAB_PARAM_KINDS as readonly string[]).includes(value);
}

/** The open intent (`agent:<id>`) for a tab a link can reopen, or null when a link can't name it. */
export function formatWorkspaceTabIntent(target: WorkspaceTabTarget): string | null {
  if (target.kind === "agent") {
    return `agent:${target.agentId}`;
  }
  if (target.kind === "terminal") {
    return `terminal:${target.terminalId}`;
  }
  if (target.kind === "file") {
    const encodedPath = encodeFilePathForPathSegment(target.path);
    return encodedPath ? `file:${encodedPath}` : null;
  }
  return null;
}

/** The open intent that route params name, or null. */
export function readWorkspaceTabIntent(params: Partial<Record<string, unknown>>): string | null {
  for (const kind of WORKSPACE_TAB_PARAM_KINDS) {
    const value = params[kind];
    if (typeof value === "string" && value.trim()) {
      return `${kind}:${value.trim()}`;
    }
  }
  return null;
}

/** Route params that name `intent` and clear the other kinds. */
export function buildWorkspaceTabParams(intent: string | null): WorkspaceTabParams {
  const params: WorkspaceTabParams = { agent: undefined, terminal: undefined, file: undefined };
  const separator = intent?.indexOf(":") ?? -1;
  if (intent && separator > 0) {
    const kind = intent.slice(0, separator);
    if (isWorkspaceTabParamKind(kind)) {
      params[kind] = intent.slice(separator + 1);
    }
  }
  return params;
}

/**
 * Search param that names a prompt in the agent tab's chat: `?agent=<id>&prompt=<seq>`, where
 * `seq` is the prompt's timeline position. Positions survive rewinds, so a link to a rewound
 * prompt opens the chat and finds nothing to jump to.
 */
export const WORKSPACE_PROMPT_PARAM = "prompt";

/** The prompt position a route param names, or null when it names none. */
export function parseWorkspacePromptParam(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    return null;
  }
  const seq = Number(value.trim());
  return Number.isSafeInteger(seq) ? seq : null;
}

export function formatWorkspacePromptParam(seq: number | null): string | undefined {
  return seq === null ? undefined : String(seq);
}
