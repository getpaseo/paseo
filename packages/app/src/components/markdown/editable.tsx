import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ReactElement } from "react";
import type { MarkdownLineSeparator, MarkdownReadOnlyReason } from "@/rich-text";

/** What a file's Markdown needs to be edited: where its body goes and how it is saved. */
export interface MarkdownEdit {
  lineSeparator: MarkdownLineSeparator;
  onChange(body: string): void;
  onSave(): void;
  /** Why the body stays read-only, or null once it shows editable. */
  onReadOnlyChange(reason: MarkdownReadOnlyReason | null): void;
}

export interface EditableMarkdownProps {
  text: string;
  edit: MarkdownEdit;
  /** The read-only rendering, shown while the editor loads and whenever it cannot edit `text`. */
  readOnly: ReactElement;
  filePath: string;
  workspaceRoot?: string;
  client?: DaemonClient | null;
  serverId?: string;
}

// Native shows Markdown read-only.
export function EditableMarkdown({ readOnly }: EditableMarkdownProps): ReactElement {
  return readOnly;
}
