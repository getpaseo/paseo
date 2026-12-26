import type { AgentAttachment } from "./messages.js";
import type { WorkspaceFileReference } from "./agent-types.js";

/**
 * Extracts the safe display metadata emitted for a workspace-file attachment.
 * Other text attachments can contain arbitrary user content, so they are never
 * copied into the durable timeline metadata.
 */
export function workspaceFileReferenceFromAgentAttachment(
  attachment: AgentAttachment,
): WorkspaceFileReference | null {
  if (attachment.type !== "text" || attachment.externalResource || attachment.contextKind) {
    return null;
  }
  const match = /^Workspace file: (.+?)(?:\nLines: (\d+)-(\d+))?$/.exec(attachment.text);
  if (!match || attachment.title !== match[1].split("/").pop()) {
    return null;
  }
  const path = match[1].trim();
  if (!path) return null;
  if (!match[2]) {
    return { path, selection: { kind: "whole_file" } };
  }
  const startLine = Number(match[2]);
  const endLine = Number(match[3]);
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || endLine < startLine) {
    return null;
  }
  return { path, selection: { kind: "line_range", startLine, endLine } };
}

export function workspaceFileReferencesFromAgentAttachments(
  attachments: readonly AgentAttachment[] | undefined,
): WorkspaceFileReference[] | undefined {
  const references = (attachments ?? [])
    .map(workspaceFileReferenceFromAgentAttachment)
    .filter((reference): reference is WorkspaceFileReference => reference !== null);
  return references.length > 0 ? references : undefined;
}
