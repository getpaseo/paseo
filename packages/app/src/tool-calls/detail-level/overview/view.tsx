import React, { memo, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { ScrollView } from "react-native";
import Wrench from "lucide-react-native/icons/wrench";
import { StyleSheet } from "react-native-unistyles";
import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";
import { useDisclosureHold } from "@/agent-stream/disclosure";
import { IndentRail } from "@/components/indent-rail";
import { ExpandableBadge } from "@/components/message";
import { ToolCallDetailsContent } from "@/components/tool-call-details";
import { useToolCallSheet } from "@/components/tool-call-sheet";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useRevealedText } from "@/hooks/use-revealed-text";
import { useCreatedAgentModel } from "@/tool-calls/created-agent-model";
import { useToolCallExpanded, useToolCallExpansion } from "@/tool-calls/expansion-context";
import { buildToolCallPresentation } from "@/tool-calls/presentation";
import { useTargetAgentTitle } from "@/tool-calls/use-target-agent-title";
import type { StreamItem, ThoughtItem, ToolCallItem } from "@/types/stream";
import { resolveToolCallIcon } from "@/utils/tool-call-icon";
import { describeToolCall } from "../grouping";
import { useOverviewSummaryLabel } from "./label";
import type { OverviewSummary, OverviewToolCallGroup } from "./model";
import { OverviewToolCallGroupSheet } from "./sheet";

export const TOOL_CALL_RUN_DETAIL_MAX_HEIGHT = 400;
const TOOL_CALL_GROUP_MAX_HEIGHT = 460;
const EMPTY_SUMMARY: OverviewSummary = {
  thoughtCount: 0,
  editedFileCount: 0,
  commandCount: 0,
  readFileCount: 0,
  searchCount: 0,
  otherToolCount: 0,
  paseoActions: {},
};

export interface ToolCallRunRowProps {
  item: Extract<StreamItem, { kind: "tool_call" | "thought" }>;
  group: OverviewToolCallGroup | undefined;
  isGroupExpanded: boolean;
  isLastInSequence: boolean;
  cwd?: string;
  serverId?: string;
  autoExpandReasoning: boolean;
  onGroupExpandedChange: (groupId: string, expanded: boolean) => void;
  onOpenFilePath?: (filePath: string) => void;
  onInlineDetailsExpandedChangeByItemId?: (itemId: string, expanded: boolean) => void;
  children?: ReactNode;
}

function getLoneItemDescriptor(item: ToolCallItem | ThoughtItem, revealedThoughtText: string) {
  if (item.kind === "thought") {
    const detail: ToolCallDetail = {
      type: "unknown",
      input: revealedThoughtText.trimEnd(),
      output: null,
    };
    return {
      toolName: "thinking",
      mcp: undefined,
      status: item.status === "ready" ? ("completed" as const) : ("executing" as const),
      error: null as unknown,
      detail,
      metadata: undefined,
    };
  }
  const descriptor = describeToolCall(item);
  return {
    toolName: descriptor.name,
    mcp: descriptor.mcp,
    status: descriptor.status,
    error: descriptor.error,
    detail: descriptor.detail,
    metadata: descriptor.metadata,
  };
}

function resolveBadgeDisplay(input: {
  group: OverviewToolCallGroup | undefined;
  aggregateSummary: string;
  loneDescriptor: ReturnType<typeof getLoneItemDescriptor>;
  lonePresentation: ReturnType<typeof buildToolCallPresentation>;
  loneCreatedAgentModel: ReturnType<typeof useCreatedAgentModel>;
}) {
  if (input.group) {
    return {
      testID: "tool-call-group",
      label: input.aggregateSummary,
      secondaryLabel: undefined,
      trailing: undefined,
      icon: Wrench,
      isLoading: input.group.isLoading,
      isError: false,
      canOpenDetails: true,
    };
  }
  return {
    testID: "tool-call-badge",
    label: input.lonePresentation.displayName,
    secondaryLabel: input.lonePresentation.summary,
    trailing: input.loneCreatedAgentModel,
    icon: input.lonePresentation.icon,
    isLoading:
      input.loneDescriptor.status === "running" || input.loneDescriptor.status === "executing",
    isError: input.loneDescriptor.status === "failed",
    canOpenDetails: input.lonePresentation.canOpenDetails,
  };
}

function useToolCallRunPresentation(input: {
  item: ToolCallRunRowProps["item"];
  group: ToolCallRunRowProps["group"];
  cwd: string | undefined;
  serverId: string | undefined;
}) {
  const { item, group, cwd, serverId } = input;
  const revealedThoughtText = useRevealedText(
    item.kind === "thought" ? item.text : "",
    item.kind === "thought" && item.status !== "ready" ? "streaming" : "complete",
  );
  const loneDescriptor = useMemo(
    () => getLoneItemDescriptor(item, revealedThoughtText),
    [item, revealedThoughtText],
  );
  const targetAgentTitle = useTargetAgentTitle({
    serverId,
    toolName: loneDescriptor.toolName,
    mcp: loneDescriptor.mcp,
    detail: loneDescriptor.detail,
  });
  const loneCreatedAgentModel = useCreatedAgentModel({
    serverId,
    cwd,
    toolName: loneDescriptor.toolName,
    mcp: loneDescriptor.mcp,
    detail: loneDescriptor.detail,
  });
  const lonePresentation = useMemo(
    () =>
      buildToolCallPresentation({
        toolName: loneDescriptor.toolName,
        mcp: loneDescriptor.mcp,
        status: loneDescriptor.status,
        error: loneDescriptor.error ?? null,
        detail: loneDescriptor.detail,
        metadata: loneDescriptor.metadata,
        cwd,
        targetAgentTitle,
        resolveIcon: resolveToolCallIcon,
      }),
    [cwd, loneDescriptor, targetAgentTitle],
  );
  const aggregateSummary = useOverviewSummaryLabel(group?.summary ?? EMPTY_SUMMARY);
  return {
    loneDescriptor,
    lonePresentation,
    loneCreatedAgentModel,
    aggregateSummary,
  };
}

/**
 * Unified 1..N tool-run row shell. Keeps a single `<ExpandableBadge>` mounted as a lone tool call
 * (or thought) grows into a multi-call group, preserving card geometry, hover/shimmer state, and
 * any expanded tool details inside.
 */
export const ToolCallRunRow = memo(function ToolCallRunRow({
  item,
  group,
  isGroupExpanded,
  isLastInSequence,
  cwd,
  serverId,
  autoExpandReasoning,
  onGroupExpandedChange,
  onOpenFilePath,
  onInlineDetailsExpandedChangeByItemId,
  children,
}: ToolCallRunRowProps) {
  const isCompact = useIsCompactFormFactor();
  const hold = useDisclosureHold();
  const { openToolCall } = useToolCallSheet();
  const expansion = useToolCallExpansion();

  const { expanded: loneExpanded, toggle: toggleLoneExpanded } = useToolCallExpanded({
    callId: item.id,
    defaultExpanded: item.kind === "thought" ? autoExpandReasoning : false,
    standalone: true,
  });

  const { loneDescriptor, lonePresentation, loneCreatedAgentModel, aggregateSummary } =
    useToolCallRunPresentation({
      item,
      group,
      cwd,
      serverId,
    });

  const isGrouped = group !== undefined;
  const isThoughtForceInline = !isGrouped && item.kind === "thought" && autoExpandReasoning;
  const shouldRenderInline = !isCompact || isThoughtForceInline;
  const isExpanded = isGrouped
    ? shouldRenderInline && isGroupExpanded
    : shouldRenderInline && loneExpanded;

  const isInlineLoneExpanded = shouldRenderInline && !isGrouped && loneExpanded;
  useEffect(() => {
    onInlineDetailsExpandedChangeByItemId?.(item.id, isInlineLoneExpanded);
  }, [isInlineLoneExpanded, item.id, onInlineDetailsExpandedChangeByItemId]);
  useEffect(() => {
    return () => {
      onInlineDetailsExpandedChangeByItemId?.(item.id, false);
    };
  }, [item.id, onInlineDetailsExpandedChangeByItemId]);

  const handleOpenFile = useMemo(() => {
    if (isGrouped) return undefined;
    const openFilePath = lonePresentation.openFilePath;
    if (!openFilePath || !onOpenFilePath) return undefined;
    return () => onOpenFilePath(openFilePath);
  }, [isGrouped, lonePresentation.openFilePath, onOpenFilePath]);

  const groupId = group?.run.id ?? item.id;
  const handleToggle = useCallback(() => {
    if (isGrouped) {
      const apply = () => onGroupExpandedChange(groupId, !isGroupExpanded);
      if (isCompact) apply();
      else hold(apply);
      return;
    }
    if (!shouldRenderInline) {
      openToolCall({
        toolName: loneDescriptor.toolName,
        mcp: loneDescriptor.mcp,
        displayName: lonePresentation.displayName,
        summary: lonePresentation.summary,
        detail: lonePresentation.detail,
        errorText: lonePresentation.errorText,
        icon: lonePresentation.icon,
        showLoadingSkeleton: lonePresentation.isLoadingDetails,
      });
    } else {
      hold(toggleLoneExpanded);
    }
  }, [
    groupId,
    hold,
    isCompact,
    isGroupExpanded,
    isGrouped,
    loneDescriptor.mcp,
    loneDescriptor.toolName,
    lonePresentation.detail,
    lonePresentation.displayName,
    lonePresentation.errorText,
    lonePresentation.icon,
    lonePresentation.isLoadingDetails,
    lonePresentation.summary,
    onGroupExpandedChange,
    openToolCall,
    shouldRenderInline,
    toggleLoneExpanded,
  ]);

  const closeGroup = useCallback(() => {
    onGroupExpandedChange(groupId, false);
  }, [groupId, onGroupExpandedChange]);

  const hasExpandedEarlierCall = group
    ? group.run.calls.slice(0, -1).some((call) => expansion.isCallExpanded(call.id, false))
    : false;
  const latestCallId = group?.run.latest.id ?? item.id;

  const renderDetails = useCallback(() => {
    if (!shouldRenderInline) return null;
    if (isGrouped) {
      return (
        <InlineGroupDetails
          latestCallId={latestCallId}
          hasExpandedEarlierCall={hasExpandedEarlierCall}
        >
          {children}
        </InlineGroupDetails>
      );
    }
    return (
      <ToolCallDetailsContent
        borderless
        toolName={loneDescriptor.toolName}
        mcp={loneDescriptor.mcp}
        detail={lonePresentation.detail}
        errorText={lonePresentation.errorText}
        maxHeight={TOOL_CALL_RUN_DETAIL_MAX_HEIGHT}
        showLoadingSkeleton={lonePresentation.isLoadingDetails}
      />
    );
  }, [
    children,
    hasExpandedEarlierCall,
    isGrouped,
    latestCallId,
    loneDescriptor.mcp,
    loneDescriptor.toolName,
    lonePresentation.detail,
    lonePresentation.errorText,
    lonePresentation.isLoadingDetails,
    shouldRenderInline,
  ]);

  const badge = resolveBadgeDisplay({
    group,
    aggregateSummary,
    loneDescriptor,
    lonePresentation,
    loneCreatedAgentModel,
  });

  return (
    <>
      <ExpandableBadge
        testID={badge.testID}
        label={badge.label}
        secondaryLabel={badge.secondaryLabel}
        trailing={badge.trailing}
        icon={badge.icon}
        isLoading={badge.isLoading}
        isError={badge.isError}
        isExpanded={isExpanded}
        isLastInSequence={isLastInSequence}
        onToggle={badge.canOpenDetails ? handleToggle : undefined}
        onOpenFile={handleOpenFile}
        renderDetails={badge.canOpenDetails && shouldRenderInline ? renderDetails : undefined}
        borderlessWhenExpanded={isGrouped}
      />
      {isCompact && isGrouped ? (
        <OverviewToolCallGroupSheet
          visible={isGroupExpanded}
          summary={aggregateSummary}
          onClose={closeGroup}
        >
          {children}
        </OverviewToolCallGroupSheet>
      ) : null}
    </>
  );
});
ToolCallRunRow.displayName = "ToolCallRunRow";

function InlineGroupDetails({
  latestCallId,
  hasExpandedEarlierCall,
  children,
}: {
  latestCallId: string;
  hasExpandedEarlierCall: boolean;
  children: ReactNode;
}) {
  const scrollRef = useRef<ScrollView>(null);
  const lastRevealedCall = useRef<string | null>(null);
  const revealLatestCall = useCallback(() => {
    // Keep the reader's place if they expanded an earlier tool inside the run, or if this call was already revealed.
    if (hasExpandedEarlierCall || lastRevealedCall.current === latestCallId) return;
    lastRevealedCall.current = latestCallId;
    scrollRef.current?.scrollToEnd({ animated: false });
  }, [hasExpandedEarlierCall, latestCallId]);
  return (
    <ScrollView
      ref={scrollRef}
      style={styles.scroll}
      contentContainerStyle={styles.content}
      nestedScrollEnabled
      showsVerticalScrollIndicator
      onContentSizeChange={revealLatestCall}
    >
      <IndentRail>{children}</IndentRail>
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  scroll: {
    maxHeight: TOOL_CALL_GROUP_MAX_HEIGHT,
  },
  content: {
    paddingTop: theme.spacing[1],
    paddingHorizontal: 13,
  },
}));
