import equal from "fast-deep-equal";
import type { ComposerAttachment, WorkspaceComposerAttachment } from "@/attachments/types";
import { useWorkspaceAttachmentsStore } from "@/attachments/workspace-attachments-store";
import { isPullRequestContextAttachment } from "@/attachments/workspace-attachment-utils";

export function getAttachmentKey(attachment: WorkspaceComposerAttachment): string {
  if (attachment.kind === "browser_element") {
    return JSON.stringify({
      type: "browser_element",
      url: attachment.attachment.url,
      selector: attachment.attachment.selector,
      tag: attachment.attachment.tag,
      text: attachment.attachment.text,
      html: attachment.attachment.outerHTML,
      comment: attachment.attachment.comment ?? null,
    });
  }
  if (isPullRequestContextAttachment(attachment)) {
    return JSON.stringify({
      kind: attachment.kind,
      id: attachment.id,
    });
  }
  if (attachment.kind === "chat_history") {
    return JSON.stringify({
      kind: attachment.kind,
      id: attachment.id,
    });
  }
  return JSON.stringify({
    type: "review",
    cwd: attachment.attachment.cwd,
    mode: attachment.attachment.mode,
    baseRef: attachment.attachment.baseRef ?? null,
    reviewDraftKey: attachment.reviewDraftKey,
    comments: attachment.attachment.comments.map((comment) => ({
      filePath: comment.filePath,
      side: comment.side,
      lineNumber: comment.lineNumber,
      body: comment.body,
    })),
  });
}

/** Drop obsolete recovery snapshots without adding feedback excluded from the submission. */
export function keepCurrentSelectedReviews(input: {
  selected: readonly WorkspaceComposerAttachment[];
  current: readonly WorkspaceComposerAttachment[];
}): WorkspaceComposerAttachment[] {
  const currentReviews = input.current.filter((attachment) => attachment.kind === "review");
  return input.selected.filter(
    (attachment) =>
      attachment.kind !== "review" ||
      currentReviews.some(
        (review) =>
          review.reviewDraftKey === attachment.reviewDraftKey &&
          equal(review.attachment, attachment.attachment),
      ),
  );
}

export function removeWorkspaceAttachmentsMatching(input: {
  selectedKey: string;
  scopeKeys: readonly string[];
}): void {
  const { attachmentsByScope, setWorkspaceAttachments } = useWorkspaceAttachmentsStore.getState();
  for (const scopeKey of input.scopeKeys) {
    const attachments = attachmentsByScope[scopeKey] ?? [];
    const nextAttachments = attachments.filter(
      (attachment) => getAttachmentKey(attachment) !== input.selectedKey,
    );
    if (nextAttachments.length !== attachments.length) {
      setWorkspaceAttachments({ scopeKey, attachments: nextAttachments });
    }
  }
}

function isSentContextAttachment(
  attachment: ComposerAttachment,
): attachment is WorkspaceComposerAttachment {
  return (
    attachment.kind === "browser_element" ||
    attachment.kind === "chat_history" ||
    isPullRequestContextAttachment(attachment)
  );
}

export function removeSentContextAttachments(input: {
  attachments: readonly ComposerAttachment[];
  scopeKeys: readonly string[];
}): void {
  const sentContextKeys = input.attachments.filter(isSentContextAttachment).map(getAttachmentKey);
  for (const key of sentContextKeys) {
    removeWorkspaceAttachmentsMatching({ selectedKey: key, scopeKeys: input.scopeKeys });
  }
}
