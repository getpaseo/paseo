import type { AttachmentMetadata } from "@/attachments/types";
import { getFileTypeLabel } from "@/attachments/file-types";
import type { AttachmentPillContent } from "@/attachments/attachment-pill-content";
import type { AttachmentEntry } from "./types";

/** How an attachment responds to a tap, to remove, and how it announces both. */
export type AttachmentEntryActions = Pick<
  AttachmentEntry,
  "open" | "openLabel" | "onRemove" | "removeLabel" | "testID"
>;

/** An image, named by its file when it has one and by `untitled` when it has none. */
export function imageEntry(
  input: {
    key: string;
    metadata: AttachmentMetadata | null;
    fileName: string | null | undefined;
    mimeType: string;
    untitled: string;
  } & AttachmentEntryActions,
): AttachmentEntry {
  const { metadata, fileName, mimeType, untitled, ...rest } = input;
  const subtype = mimeType.split("/")[1]?.toUpperCase() ?? "";
  return {
    ...rest,
    lead: { type: "image", metadata },
    title: fileName || untitled,
    type: (fileName ? getFileTypeLabel(fileName) : null) ?? subtype,
    kind: { type: "image" },
  };
}

/** What the summary counts a named file as: its type, or its name when it has no type. */
export function fileKind(fileName: string, fallbackType = ""): AttachmentEntry["kind"] {
  const fileType = getFileTypeLabel(fileName) ?? fallbackType;
  return fileType ? { type: "file", fileType } : { type: "other", name: fileName };
}

/** An attachment drawn from its pill content: an icon, its title, and its subtitle as the type. */
export function contentEntry(
  input: {
    key: string;
    content: AttachmentPillContent;
    /** What follows the name when the content's subtitle is too long for that. */
    type?: string;
    kind?: AttachmentEntry["kind"];
  } & AttachmentEntryActions,
): AttachmentEntry {
  const { content, type, kind, ...rest } = input;
  return {
    ...rest,
    lead: { type: "icon", icon: content.icon },
    title: content.title,
    type: type ?? content.subtitle,
    detail: content.subtitle,
    kind: kind ?? { type: "other", name: content.title },
  };
}
