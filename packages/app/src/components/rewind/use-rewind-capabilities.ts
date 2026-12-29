import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { AgentCapabilityFlags } from "@getpaseo/protocol/agent-types";

export type RewindMode = "conversation" | "files" | "both";

export interface RewindMenuItem {
  mode: RewindMode;
  label: string;
  testID: string;
}

export interface RewindMenuLabels {
  conversation: string;
  files: string;
  both: string;
}

const DEFAULT_REWIND_MENU_LABELS: RewindMenuLabels = {
  conversation: "Rewind conversation",
  files: "Rewind files",
  both: "Rewind conversation and files",
};

export function isRewindableMessage(messageId: string | undefined, hasContent: boolean): boolean {
  return Boolean(messageId) && hasContent;
}

export function hasRewindCapabilities(
  capabilities:
    | Pick<
        AgentCapabilityFlags,
        "supportsRewindConversation" | "supportsRewindFiles" | "supportsRewindBoth"
      >
    | null
    | undefined,
): boolean {
  return Boolean(
    capabilities &&
    (capabilities.supportsRewindConversation ||
      capabilities.supportsRewindFiles ||
      capabilities.supportsRewindBoth),
  );
}

/**
 * Whether a user prompt belongs to the active provider segment (after the latest provider switch).
 * Prompts from earlier provider segments cannot be rewound.
 */
export function isPromptInActiveSegment(
  timelineCursor: { anchorSeq?: number; seq?: number } | undefined,
  activeSegmentStartSeq: number | undefined,
): boolean {
  if (!activeSegmentStartSeq || activeSegmentStartSeq <= 0) return true;
  const anchor = timelineCursor?.anchorSeq ?? timelineCursor?.seq;
  if (anchor === undefined) return true;
  return anchor > activeSegmentStartSeq;
}

export function resolveRewindMenuItems(
  capabilities:
    | Pick<
        AgentCapabilityFlags,
        "supportsRewindConversation" | "supportsRewindFiles" | "supportsRewindBoth"
      >
    | null
    | undefined,
  labelsInput?: Partial<RewindMenuLabels>,
): RewindMenuItem[] {
  if (!capabilities) {
    return [];
  }
  const labels = { ...DEFAULT_REWIND_MENU_LABELS, ...labelsInput };
  const items: RewindMenuItem[] = [];
  if (capabilities.supportsRewindConversation) {
    items.push({
      mode: "conversation",
      label: labels.conversation,
      testID: "rewind-menu-conversation",
    });
  }
  if (capabilities.supportsRewindFiles) {
    items.push({
      mode: "files",
      label: labels.files,
      testID: "rewind-menu-files",
    });
  }
  if (capabilities.supportsRewindBoth) {
    items.push({
      mode: "both",
      label: labels.both,
      testID: "rewind-menu-both",
    });
  }
  return items;
}

export function useRewindMenuItems(
  capabilities: Parameters<typeof resolveRewindMenuItems>[0],
): RewindMenuItem[] {
  const { t } = useTranslation();
  return useMemo(
    () =>
      resolveRewindMenuItems(capabilities, {
        conversation: t("rewind.actions.conversation"),
        files: t("rewind.actions.files"),
        both: t("rewind.actions.both"),
      }),
    [capabilities, t],
  );
}
