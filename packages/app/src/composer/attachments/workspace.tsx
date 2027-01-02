import { useCallback, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type {
  ComposerAttachment,
  UserComposerAttachment,
  WorkspaceComposerAttachment,
} from "@/attachments/types";
import { getWorkspaceAttachmentPillContent } from "@/attachments/attachment-pill-content";
import {
  isWorkspaceAttachment,
  isPullRequestContextAttachment,
  userAttachmentsOnly,
  workspaceAttachmentToSubmitAttachment,
} from "@/attachments/workspace-attachment-utils";
import {
  getAttachmentKey,
  removeSentContextAttachments,
  removeWorkspaceAttachmentsMatching,
} from "./workspace-cleanup";
import { useClearReviewDraft } from "@/review/store";
import { useKeyedState } from "@/hooks/use-keyed-state";

const EMPTY_SCOPE_KEYS: readonly string[] = [];

interface WorkspaceAttachmentBindingInput {
  /** What the suppression choices belong to; they reset when it changes. */
  scopeKey: string;
  scopeKeys?: readonly string[];
  normalAttachments: UserComposerAttachment[];
  workspaceAttachments: readonly WorkspaceComposerAttachment[];
  onOpenWorkspaceAttachment?: (attachment: WorkspaceComposerAttachment) => void;
}

interface RemoveWorkspaceAttachmentInput {
  selectedAttachments: readonly ComposerAttachment[];
  index: number;
}

interface OpenWorkspaceAttachmentInput {
  attachment: ComposerAttachment;
}

interface CompleteSubmitInput {
  result: "noop" | "queued" | "submitted" | "failed";
  outgoingAttachments: readonly ComposerAttachment[];
}

interface ComposerWorkspaceAttachmentBinding {
  selectedAttachments: ComposerAttachment[];
  buildOutgoingAttachments: (normalAttachments: UserComposerAttachment[]) => ComposerAttachment[];
  removeAttachment: (input: RemoveWorkspaceAttachmentInput) => boolean;
  openAttachment: (input: OpenWorkspaceAttachmentInput) => boolean;
  beginSubmit: (attachments: readonly ComposerAttachment[]) => void;
  clearSentAttachments: (attachments: readonly ComposerAttachment[]) => void;
  completeSubmit: (input: CompleteSubmitInput) => void;
  resetSuppression: () => void;
}

function getOpenAccessibilityLabel(
  attachment: WorkspaceComposerAttachment,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (attachment.kind === "browser_element") {
    return t("composer.attachments.openBrowserElement");
  }
  if (isPullRequestContextAttachment(attachment)) {
    return "Open context attachment";
  }
  if (attachment.kind === "chat_history") {
    return "Open chat history attachment";
  }
  return t("composer.attachments.openReview");
}

function getRemoveAccessibilityLabel(
  attachment: WorkspaceComposerAttachment,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (attachment.kind === "browser_element") {
    return t("composer.attachments.removeBrowserElement");
  }
  if (isPullRequestContextAttachment(attachment)) {
    return "Remove context attachment";
  }
  if (attachment.kind === "chat_history") {
    return "Remove chat history attachment";
  }
  return t("composer.attachments.removeReview");
}

function getPillTestID(attachment: WorkspaceComposerAttachment): string {
  if (attachment.kind === "chat_history") {
    return "composer-chat-history-attachment-pill";
  }
  return "composer-review-attachment-pill";
}

export function useClearSentAttachments(scopeKeys: readonly string[]) {
  const clearReviewDraft = useClearReviewDraft();
  return useCallback(
    (attachments: readonly ComposerAttachment[]) => {
      for (const attachment of attachments) {
        if (attachment.kind === "review") {
          clearReviewDraft({ key: attachment.reviewDraftKey });
        }
      }
      removeSentContextAttachments({ attachments, scopeKeys });
    },
    [clearReviewDraft, scopeKeys],
  );
}

function useWorkspaceAttachmentBinding({
  scopeKey,
  scopeKeys = EMPTY_SCOPE_KEYS,
  normalAttachments,
  workspaceAttachments,
  onOpenWorkspaceAttachment,
}: WorkspaceAttachmentBindingInput): ComposerWorkspaceAttachmentBinding {
  const [suppressedKeys, setSuppressedKeys] = useKeyedState<readonly string[]>(scopeKey, []);
  const workspaceAttachmentKeys = useMemo(
    () => workspaceAttachments.map(getAttachmentKey),
    [workspaceAttachments],
  );
  const activeWorkspaceAttachments = useMemo(
    () =>
      workspaceAttachments.filter(
        (attachment, index) => !suppressedKeys.includes(workspaceAttachmentKeys[index] ?? ""),
      ),
    [suppressedKeys, workspaceAttachmentKeys, workspaceAttachments],
  );

  const selectedAttachments = useMemo<ComposerAttachment[]>(
    () =>
      activeWorkspaceAttachments.length > 0
        ? [...normalAttachments, ...activeWorkspaceAttachments]
        : normalAttachments,
    [activeWorkspaceAttachments, normalAttachments],
  );

  useEffect(() => {
    setSuppressedKeys((current) => {
      const next = current.filter((suppressedKey) =>
        workspaceAttachmentKeys.includes(suppressedKey),
      );
      return next.length === current.length ? current : next;
    });
  }, [setSuppressedKeys, workspaceAttachmentKeys]);

  const buildOutgoingAttachments = useCallback(
    (attachments: UserComposerAttachment[]): ComposerAttachment[] =>
      activeWorkspaceAttachments.length > 0
        ? [...attachments, ...activeWorkspaceAttachments]
        : attachments,
    [activeWorkspaceAttachments],
  );

  const suppressWorkspaceAttachment = useCallback(
    (attachment: WorkspaceComposerAttachment) => {
      const key = getAttachmentKey(attachment);
      setSuppressedKeys((current) => (current.includes(key) ? current : [...current, key]));
    },
    [setSuppressedKeys],
  );

  const clearSentAttachments = useClearSentAttachments(scopeKeys);

  const removeAttachment = useCallback(
    ({ selectedAttachments: current, index }: RemoveWorkspaceAttachmentInput) => {
      const selected = current[index];
      if (isWorkspaceAttachment(selected)) {
        if (
          selected.kind === "browser_element" ||
          selected.kind === "chat_history" ||
          isPullRequestContextAttachment(selected)
        ) {
          const selectedKey = getAttachmentKey(selected);
          removeWorkspaceAttachmentsMatching({ selectedKey, scopeKeys });
          return true;
        }
        suppressWorkspaceAttachment(selected);
        return true;
      }
      return false;
    },
    [suppressWorkspaceAttachment, scopeKeys],
  );

  const openAttachment = useCallback(
    ({ attachment }: OpenWorkspaceAttachmentInput) => {
      if (!isWorkspaceAttachment(attachment) || attachment.kind !== "review") {
        return false;
      }
      onOpenWorkspaceAttachment?.(attachment);
      return true;
    },
    [onOpenWorkspaceAttachment],
  );

  const resetSuppression = useCallback(() => {
    setSuppressedKeys([]);
  }, [setSuppressedKeys]);

  const beginSubmit = useCallback(
    (attachments: readonly ComposerAttachment[]) => {
      const keys = attachments.filter(isWorkspaceAttachment).map(getAttachmentKey);
      if (keys.length === 0) return;
      setSuppressedKeys((current) => {
        const next = new Set(current);
        for (const key of keys) next.add(key);
        return next.size === current.length ? current : Array.from(next);
      });
    },
    [setSuppressedKeys],
  );

  const completeSubmit = useCallback(
    ({ result, outgoingAttachments }: CompleteSubmitInput) => {
      if (result === "submitted" || result === "queued") {
        clearSentAttachments(outgoingAttachments);
      }
      if (result === "queued" || result === "submitted" || result === "failed") {
        resetSuppression();
      }
    },
    [clearSentAttachments, resetSuppression],
  );

  return {
    selectedAttachments,
    buildOutgoingAttachments,
    removeAttachment,
    openAttachment,
    beginSubmit,
    clearSentAttachments,
    completeSubmit,
    resetSuppression,
  };
}

/** What a workspace attachment shows and says, in the terms every view of it shares. */
function describeWorkspaceAttachment(
  attachment: WorkspaceComposerAttachment,
  t: ReturnType<typeof useTranslation>["t"],
) {
  return {
    content: getWorkspaceAttachmentPillContent(attachment, t),
    openLabel: getOpenAccessibilityLabel(attachment, t),
    removeLabel: getRemoveAccessibilityLabel(attachment, t),
    testID: getPillTestID(attachment),
  };
}

export const composerWorkspaceAttachment = {
  is: isWorkspaceAttachment,
  describe: describeWorkspaceAttachment,
  toSubmitAttachment: workspaceAttachmentToSubmitAttachment,
  userAttachmentsOnly,
  useBinding: useWorkspaceAttachmentBinding,
};
