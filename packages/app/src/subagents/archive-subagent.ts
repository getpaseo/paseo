import { countedBackgroundWork } from "@getpaseo/protocol/agent-state-bucket";
import type { Agent } from "@/stores/session-store";
import type { ConfirmDialogInput } from "@/utils/confirm-dialog";

export interface ResolveArchiveSubagentDialogInput {
  title: Agent["title"] | null | undefined;
  status: Agent["status"] | null | undefined;
  backgroundWork?: Agent["backgroundWork"];
  waitingOn?: Agent["waitingOn"];
}

// Canonical busy for archiving: a running turn, anything it waits on, or counted
// background work. waitingOn is checked directly (not via the ?? fallback in
// isAgentBusy) so an explicit waitingOn: 0 does not mask counted background work.
function isBusyForArchiveDialog(input: ResolveArchiveSubagentDialogInput): boolean {
  return (
    input.status === "running" ||
    (input.waitingOn ?? 0) > 0 ||
    countedBackgroundWork(input.backgroundWork) > 0
  );
}

// The warning the dialog actually shows for a snapshot, strongest first.
function archiveDialogWarning(
  input: ResolveArchiveSubagentDialogInput,
): "running" | "background" | "none" {
  if (isBusyForArchiveDialog(input)) {
    return "running";
  }
  if (input.backgroundWork?.count) {
    return "background";
  }
  return "none";
}

function resolveSubagentLabel(title: Agent["title"] | null | undefined): string | null {
  if (typeof title !== "string") {
    return null;
  }
  const normalized = title.trim();
  if (!normalized) {
    return null;
  }
  if (normalized.toLowerCase() === "new agent") {
    return null;
  }
  return normalized;
}

export function resolveArchiveSubagentDialog(
  input: ResolveArchiveSubagentDialogInput,
): ConfirmDialogInput {
  const subagentLabel = resolveSubagentLabel(input.title) ?? "this subagent";
  const isRunning = isBusyForArchiveDialog(input);

  let message = `Remove ${subagentLabel} from the track. The subagent will be archived.`;
  if (isRunning) {
    message = `${subagentLabel} is still running. Archiving it will stop the subagent and remove it from the track.`;
  } else if (input.backgroundWork?.count) {
    message = `Archiving ${subagentLabel} will stop its background work and remove it from the track.`;
  }

  return {
    title: isRunning ? "Archive running subagent?" : "Archive subagent?",
    message,
    confirmLabel: "Archive",
    cancelLabel: "Cancel",
    destructive: true,
  };
}

export interface ArchiveSubagentDeps {
  getSubagent: (subagentId: string) => ResolveArchiveSubagentDialogInput | undefined;
  confirm: (input: ConfirmDialogInput) => Promise<boolean>;
  archiveAgent: (input: { serverId: string; agentId: string }) => Promise<void>;
  reportError: (error: unknown) => void;
}

export interface RequestArchiveSubagentInput {
  serverId: string;
  subagentId: string;
}

function dialogInputFor(
  subagent: ResolveArchiveSubagentDialogInput | undefined,
): ResolveArchiveSubagentDialogInput {
  return {
    title: subagent?.title,
    status: subagent?.status,
    backgroundWork: subagent?.backgroundWork,
    waitingOn: subagent?.waitingOn,
  };
}

// Re-ask only when the warning actually shown would change: gaining background
// work while already running shows the same running warning, so it must not
// prompt again.
function dialogWarningKey(subagent: ResolveArchiveSubagentDialogInput | undefined): string {
  return archiveDialogWarning(dialogInputFor(subagent));
}

export async function requestArchiveSubagent(
  input: RequestArchiveSubagentInput,
  deps: ArchiveSubagentDeps,
): Promise<void> {
  let presented = deps.getSubagent(input.subagentId);
  let confirmed = await deps.confirm(resolveArchiveSubagentDialog(dialogInputFor(presented)));
  // The subagent can start running (or gain background work) while the dialog is open.
  // Re-read it after each confirmation and re-ask whenever the warning it needs changed,
  // so archiving never happens on a confirmation given for a weaker warning than presented.
  while (confirmed) {
    const latest = deps.getSubagent(input.subagentId);
    if (dialogWarningKey(latest) === dialogWarningKey(presented)) {
      break;
    }
    presented = latest;
    confirmed = await deps.confirm(resolveArchiveSubagentDialog(dialogInputFor(presented)));
  }
  if (!confirmed) {
    return;
  }
  try {
    await deps.archiveAgent({ serverId: input.serverId, agentId: input.subagentId });
  } catch (error) {
    deps.reportError(error);
  }
}
