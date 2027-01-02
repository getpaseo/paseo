import React, { memo, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { ScrollView } from "react-native";
import Wrench from "lucide-react-native/icons/wrench";
import { StyleSheet } from "react-native-unistyles";
import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";
import { createAssistantImageOccurrenceKey } from "@/assistant-image/acquisition-cache";
import { useDisclosureHold } from "@/agent-stream/disclosure";
import { IndentRail } from "@/components/indent-rail";
import { ExpandableBadge } from "@/components/message";
import { ToolCallDetailsContent } from "@/components/tool-call-details";
import { useToolCallSheet, type ToolCallSheetData } from "@/components/tool-call-sheet";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useRevealedText } from "@/hooks/use-revealed-text";
import { useToolCallExpanded, useToolCallExpansion } from "@/tool-calls/expansion-context";
import {
  useToolCallPresentation,
  type ToolCallRowPresentation,
} from "@/tool-calls/use-tool-call-presentation";
import { buildToolCallPresentation } from "@/tool-calls/presentation";
import { resolveToolCallIcon } from "@/utils/tool-call-icon";
import type { StreamItem, ThoughtItem, ToolCallItem } from "@/types/stream";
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
  agentId?: string;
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
      images: undefined,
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
    images: descriptor.images,
    metadata: descriptor.metadata,
  };
}

function resolveBadgeDisplay(input: {
  group: OverviewToolCallGroup | undefined;
  aggregateSummary: string;
  loneDescriptor: ReturnType<typeof getLoneItemDescriptor>;
  lonePresentation: ToolCallRowPresentation;
}) {
  if (input.group) {
    return {
      testID: "tool-call-group",
      label: input.aggregateSummary,
      secondaryLabel: undefined,
      renderQualifier: undefined,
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
    renderQualifier: input.lonePresentation.renderQualifier,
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
  const lonePresentation = useToolCallPresentation({
    serverId,
    toolName: loneDescriptor.toolName,
    mcp: loneDescriptor.mcp,
    status: loneDescriptor.status,
    error: loneDescriptor.error ?? null,
    detail: loneDescriptor.detail,
    images: loneDescriptor.images,
    metadata: loneDescriptor.metadata,
    cwd,
  });
  const aggregateSummary = useOverviewSummaryLabel(group?.summary ?? EMPTY_SUMMARY);
  return {
    loneDescriptor,
    lonePresentation,
    aggregateSummary,
  };
}

function buildLoneToolCallSheetData(input: {
  itemId: string;
  descriptor: ReturnType<typeof getLoneItemDescriptor>;
  presentation: ToolCallRowPresentation;
  serverId: string | undefined;
  cwd: string | undefined;
  occurrenceKey: string | undefined;
  itemTimestampMs: number;
}): ToolCallSheetData {
  return {
    itemId: input.itemId,
    toolName: input.descriptor.toolName,
    mcp: input.descriptor.mcp,
    displayName: input.presentation.displayName,
    summary: input.presentation.summary,
    detail: input.presentation.detail,
    images: input.descriptor.images,
    status: input.descriptor.status,
    serverId: input.serverId,
    cwd: input.cwd,
    occurrenceKey: input.occurrenceKey,
    itemTimestampMs: input.itemTimestampMs,
    errorText: input.presentation.errorText,
    icon: input.presentation.icon,
    showLoadingSkeleton: input.presentation.isLoadingDetails,
  };
}

export function buildToolCallSheetDataFromStreamItem(input: {
  item: ToolCallItem | ThoughtItem;
  agentId?: string;
  cwd?: string;
  serverId?: string;
}): ToolCallSheetData {
  const descriptor = getLoneItemDescriptor(
    input.item,
    input.item.kind === "thought" ? input.item.text : "",
  );
  const presentation = buildToolCallPresentation({
    toolName: descriptor.toolName,
    mcp: descriptor.mcp,
    status: descriptor.status,
    error: descriptor.error ?? null,
    detail: descriptor.detail,
    images: descriptor.images,
    cwd: input.cwd,
    metadata: descriptor.metadata,
    resolveIcon: resolveToolCallIcon,
  });
  const occurrenceKey = input.agentId
    ? createAssistantImageOccurrenceKey({ agentId: input.agentId, itemId: input.item.id })
    : undefined;
  return {
    itemId: input.item.id,
    toolName: descriptor.toolName,
    mcp: descriptor.mcp,
    displayName: presentation.displayName,
    summary: presentation.summary,
    detail: presentation.detail,
    images: descriptor.images,
    status: descriptor.status,
    serverId: input.serverId,
    cwd: input.cwd,
    occurrenceKey,
    itemTimestampMs: input.item.timestamp.getTime(),
    errorText: presentation.errorText,
    icon: presentation.icon,
    showLoadingSkeleton: presentation.isLoadingDetails,
  };
}

function resolveRowExpansionState(input: {
  isGrouped: boolean;
  isCompact: boolean;
  isThought: boolean;
  autoExpandReasoning: boolean;
  isGroupExpanded: boolean;
  loneExpanded: boolean;
}) {
  const isThoughtForceInline = !input.isGrouped && input.isThought && input.autoExpandReasoning;
  const shouldRenderInline = !input.isCompact || isThoughtForceInline;
  const isExpanded =
    shouldRenderInline && (input.isGrouped ? input.isGroupExpanded : input.loneExpanded);
  const isInlineLoneExpanded = shouldRenderInline && !input.isGrouped && input.loneExpanded;
  return { shouldRenderInline, isExpanded, isInlineLoneExpanded };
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
  agentId,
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
  const itemTimestampMs = item.timestamp.getTime();
  const occurrenceKey = agentId
    ? createAssistantImageOccurrenceKey({ agentId, itemId: item.id })
    : undefined;

  const { expanded: loneExpanded, toggle: toggleLoneExpanded } = useToolCallExpanded({
    callId: item.id,
    defaultExpanded: item.kind === "thought" ? autoExpandReasoning : false,
    standalone: true,
  });

  const { loneDescriptor, lonePresentation, aggregateSummary } = useToolCallRunPresentation({
    item,
    group,
    cwd,
    serverId,
  });

  const isGrouped = group !== undefined;
  const { shouldRenderInline, isExpanded, isInlineLoneExpanded } = resolveRowExpansionState({
    isGrouped,
    isCompact,
    isThought: item.kind === "thought",
    autoExpandReasoning,
    isGroupExpanded,
    loneExpanded,
  });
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

  const loneSheetData = useMemo(
    () =>
      buildLoneToolCallSheetData({
        itemId: item.id,
        descriptor: loneDescriptor,
        presentation: lonePresentation,
        serverId,
        cwd,
        occurrenceKey,
        itemTimestampMs,
      }),
    [cwd, item.id, itemTimestampMs, loneDescriptor, lonePresentation, occurrenceKey, serverId],
  );

  const groupId = group?.run.id ?? item.id;
  const handleToggle = useCallback(() => {
    if (isGrouped) {
      const apply = () => onGroupExpandedChange(groupId, !isGroupExpanded);
      if (isCompact) apply();
      else hold(apply);
      return;
    }
    if (!shouldRenderInline) {
      openToolCall(loneSheetData);
    } else {
      hold(toggleLoneExpanded);
    }
  }, [
    groupId,
    hold,
    isCompact,
    isGroupExpanded,
    isGrouped,
    loneSheetData,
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
        images={loneDescriptor.images}
        status={loneDescriptor.status}
        serverId={serverId}
        cwd={cwd}
        occurrenceKey={occurrenceKey}
        itemTimestampMs={itemTimestampMs}
        errorText={lonePresentation.errorText}
        maxHeight={TOOL_CALL_RUN_DETAIL_MAX_HEIGHT}
        showLoadingSkeleton={lonePresentation.isLoadingDetails}
      />
    );
  }, [
    children,
    cwd,
    hasExpandedEarlierCall,
    isGrouped,
    itemTimestampMs,
    latestCallId,
    loneDescriptor.images,
    loneDescriptor.mcp,
    loneDescriptor.status,
    loneDescriptor.toolName,
    lonePresentation.detail,
    lonePresentation.errorText,
    lonePresentation.isLoadingDetails,
    occurrenceKey,
    serverId,
    shouldRenderInline,
  ]);

  const badge = resolveBadgeDisplay({
    group,
    aggregateSummary,
    loneDescriptor,
    lonePresentation,
  });

  return (
    <>
      <ExpandableBadge
        testID={badge.testID}
        label={badge.label}
        secondaryLabel={badge.secondaryLabel}
        renderQualifier={badge.renderQualifier}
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
