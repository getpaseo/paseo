import type { BotDefaultPanel } from "@getpaseo/client";
import type { WorkspaceTabTarget } from "./model";

export type BotCompanionPanelAction =
  | { type: "open-target"; target: WorkspaceTabTarget }
  | { type: "create-browser" }
  | { type: "create-terminal" }
  | { type: "unsupported" };

export function botCompanionPanelKind(panel: BotDefaultPanel): string | null {
  switch (panel) {
    case "files":
      return "files";
    case "diff":
      return "working_diff";
    case "browser":
      return "browser";
    case "terminal":
      return "terminal";
    default:
      return null;
  }
}

export function resolveBotCompanionPanelAction(input: {
  workspaceKey: string;
  panel: BotDefaultPanel | undefined;
  layoutMode: string;
  openTargets: readonly WorkspaceTabTarget[];
  openedWorkspaceKeys: ReadonlySet<string>;
}): BotCompanionPanelAction | null {
  const panel = input.panel ?? "none";
  if (
    panel === "none" ||
    input.layoutMode !== "split-panes" ||
    input.openedWorkspaceKeys.has(input.workspaceKey)
  ) {
    return null;
  }
  const kind = botCompanionPanelKind(panel);
  if (!kind) return { type: "unsupported" };
  if (input.openTargets.some((target) => target.kind === kind)) return null;
  switch (panel) {
    case "files":
      return { type: "open-target", target: { kind: "files" } };
    case "diff":
      return { type: "open-target", target: { kind: "working_diff" } };
    case "browser":
      return { type: "create-browser" };
    case "terminal":
      return { type: "create-terminal" };
    default:
      return { type: "unsupported" };
  }
}
