import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type {
  UserComposerAttachment,
  WorkspaceFileComposerAttachment,
  WorkspaceFileSelection,
} from "./types";

interface CreateWorkspaceFileAttachmentInput {
  path: string;
  selection?: WorkspaceFileSelection;
}

function normalizePath(path: string): string {
  return path.trim().replace(/^\.\//, "");
}

export function isWorkspaceFileComposerAttachment(
  value: unknown,
): value is WorkspaceFileComposerAttachment {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (
    record.kind !== "workspace_file" ||
    typeof record.path !== "string" ||
    record.path.trim().length === 0
  ) {
    return false;
  }
  const selection = record.selection;
  if (!selection || typeof selection !== "object") {
    return false;
  }
  const { kind, startLine, endLine } = selection as Record<string, unknown>;
  if (kind === "whole_file") {
    return true;
  }
  return (
    kind === "line_range" &&
    typeof startLine === "number" &&
    Number.isInteger(startLine) &&
    typeof endLine === "number" &&
    Number.isInteger(endLine) &&
    startLine > 0 &&
    endLine >= startLine
  );
}

export function createWorkspaceFileAttachment({
  path,
  selection = { kind: "whole_file" },
}: CreateWorkspaceFileAttachmentInput): WorkspaceFileComposerAttachment {
  return {
    kind: "workspace_file",
    path: normalizePath(path),
    selection,
  };
}

export function getWorkspaceFileAttachmentKey(attachment: WorkspaceFileComposerAttachment): string {
  const selection = attachment.selection;
  const selectionKey =
    selection.kind === "whole_file"
      ? selection.kind
      : `${selection.kind}:${selection.startLine}-${selection.endLine}`;
  return `${normalizePath(attachment.path)}:${selectionKey}`;
}

export function appendWorkspaceFileAttachment(
  current: UserComposerAttachment[],
  attachment: WorkspaceFileComposerAttachment,
): UserComposerAttachment[] {
  const attachmentKey = getWorkspaceFileAttachmentKey(attachment);
  const alreadyAttached = current.some(
    (candidate) =>
      candidate.kind === "workspace_file" &&
      getWorkspaceFileAttachmentKey(candidate) === attachmentKey,
  );
  return alreadyAttached ? current : [...current, attachment];
}

export function workspaceFileAttachmentToAgentAttachment(
  attachment: WorkspaceFileComposerAttachment,
): Extract<AgentAttachment, { type: "text" }> {
  const fileName = attachment.path.split("/").pop() ?? attachment.path;
  const lines =
    attachment.selection.kind === "line_range"
      ? `\nLines: ${attachment.selection.startLine}-${attachment.selection.endLine}`
      : "";
  return {
    type: "text",
    mimeType: "text/plain",
    title: fileName,
    text: `Workspace file: ${attachment.path}${lines}`,
  };
}

/**
 * What a sent workspace file says about itself, as the draft's chip does: its path and, for a
 * selection, its lines. Null for any other text attachment.
 *
 * The wire has no kind for a workspace file: it is a plain `text` attachment, which browser
 * elements, pull request context, chat history and plugin resources are too. So this reads back
 * only the exact shape `workspaceFileAttachmentToAgentAttachment` writes, with the file's name as
 * the title and nothing marking it as another kind of text. It is presentation only: it grants
 * the attachment no action.
 */
export function getSentWorkspaceFileSubtitle(
  attachment: Extract<AgentAttachment, { type: "text" }>,
): string | null {
  if (attachment.externalResource || attachment.contextKind) return null;
  const match = /^Workspace file: (.+?)(?:\nLines: (\d+)-(\d+))?$/.exec(attachment.text);
  if (!match) return null;
  const [, path, startLine, endLine] = match;
  if (attachment.title !== path.split("/").pop()) return null;
  return startLine ? `${path} · ${startLine}-${endLine}` : path;
}

export function getWorkspaceFileAttachmentSubtitle(
  attachment: WorkspaceFileComposerAttachment,
): string {
  if (attachment.selection.kind === "whole_file") {
    return attachment.path;
  }
  return `${attachment.path} · ${attachment.selection.startLine}-${attachment.selection.endLine}`;
}
