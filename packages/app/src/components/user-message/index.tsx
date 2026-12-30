import { useState, useCallback, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { Text, View, type LayoutChangeEvent, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { AgentMessage } from "@getpaseo/protocol/agent-message";
import { HostAccountAvatar } from "@/accounts";
import { Button } from "@/components/ui/button";
import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import { EdgeFade } from "@/components/ui/edge-fade";
import { useProviderIcon } from "@/components/provider-icons";
import { useSessionStore } from "@/stores/session-store";
import type { ResolvedAuthor } from "@/types/stream";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { isNative } from "@/constants/platform";
import { useDisclosureHold } from "@/agent-stream/disclosure";
import { readCurrentViewportSnapshot } from "@/shell-layout/viewport-context";
import { applyOrDeferLayoutUpdate, useLayoutCommitDeferral } from "@/utils/layout-commit-deferral";
import { useUserMessageExpanded } from "./expansion-context";
import {
  buildPreviewOverflowCacheKey,
  rememberMessagePreviewOverflow,
  resolveInitialMessagePreviewOverflow,
  resolveUserMessageTextWidth,
  USER_MESSAGE_COLLAPSED_HEIGHT,
  USER_MESSAGE_PREVIEW_HEIGHT,
} from "./preview-height";

// Show more and show less sit under the text they open and close.
const TRIGGER_BELOW_CONTENT = { triggerEdge: "bottom" } as const;
// Native View still clips with "scroll", but Yoga measures its children without
// the height cap. "hidden" caps the measured body too, hiding the expand control.
const previewStyle: ViewStyle = {
  maxHeight: USER_MESSAGE_COLLAPSED_HEIGHT,
  overflow: isNative ? "scroll" : "hidden",
};

function resolveMessagePreviewSeed(
  itemId: string,
  text: string | undefined,
  hasAttachments: boolean,
): { cacheKey: string | null; resetKey: string; initialOverflowing: boolean } {
  if (text === undefined && !hasAttachments) {
    return { cacheKey: null, resetKey: itemId, initialOverflowing: false };
  }
  const viewport = readCurrentViewportSnapshot();
  const textWidth = resolveUserMessageTextWidth(viewport.width);
  const resolvedText = text ?? "";
  const cacheKey = buildPreviewOverflowCacheKey({
    itemId,
    textLength: resolvedText.length,
    hasAttachments,
    textWidth,
    fontScale: viewport.fontScale,
  });
  const initialOverflowing = resolveInitialMessagePreviewOverflow({
    cacheKey,
    text: resolvedText,
    hasAttachments,
    textWidth,
    fontScale: viewport.fontScale,
  });
  return { cacheKey, resetKey: cacheKey, initialOverflowing };
}

/** Caps a long message at the preview height, with a control to read the rest. */
export function MessagePreview({
  itemId,
  text,
  hasAttachments = false,
  children,
}: {
  itemId: string;
  /** Optional plain-text prompt content used to decide initial overflow before layout. */
  text?: string;
  /** Whether an attachment row renders above the text inside the preview body. */
  hasAttachments?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { expanded, toggle: toggleExpanded } = useUserMessageExpanded(itemId);
  const bodyRef = useRef<View>(null);
  const { cacheKey, resetKey, initialOverflowing } = resolveMessagePreviewSeed(
    itemId,
    text,
    hasAttachments,
  );
  const [overflowState, setOverflowState] = useState(() => ({
    key: resetKey,
    overflowing: initialOverflowing,
  }));
  if (overflowState.key !== resetKey) {
    setOverflowState({ key: resetKey, overflowing: initialOverflowing });
  }
  const overflowing =
    overflowState.key === resetKey ? overflowState.overflowing : initialOverflowing;
  const overflowingRef = useRef(overflowing);
  overflowingRef.current = overflowing;
  const deferral = useLayoutCommitDeferral();
  // A hidden panel lays out at zero height, which says nothing about the message.
  const applyBodyHeight = useCallback(
    (height: number, fromLayoutEffect = false): (() => void) | undefined => {
      if (height <= 0) return undefined;
      const nextOverflowing = height > USER_MESSAGE_PREVIEW_HEIGHT;
      if (cacheKey) {
        rememberMessagePreviewOverflow(cacheKey, nextOverflowing);
      }
      if (nextOverflowing === overflowingRef.current) return undefined;
      if (fromLayoutEffect) {
        return applyOrDeferLayoutUpdate(deferral, () => {
          overflowingRef.current = nextOverflowing;
          setOverflowState({ key: resetKey, overflowing: nextOverflowing });
        });
      }
      overflowingRef.current = nextOverflowing;
      setOverflowState({ key: resetKey, overflowing: nextOverflowing });
      return undefined;
    },
    [cacheKey, deferral, resetKey],
  );
  // Measure in the commit that mounts the body: when the render-time estimate/cache already matches
  // the real height, no state update fires (zero SyncLane split leak and zero flash). Otherwise
  // `useLayoutEffect` corrects it synchronously outside split switches or defers borderline misses.
  useLayoutEffect(() => {
    return applyBodyHeight(bodyRef.current!.getBoundingClientRect().height, true);
  }, [applyBodyHeight]);
  const measure = useCallback(
    (event: LayoutChangeEvent) => {
      applyBodyHeight(event.nativeEvent.layout.height, false);
    },
    [applyBodyHeight],
  );
  const hold = useDisclosureHold();
  const toggle = useCallback(
    () => hold(toggleExpanded, TRIGGER_BELOW_CONTENT),
    [hold, toggleExpanded],
  );
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);
  return (
    <View style={!expanded && previewStyle}>
      <View ref={bodyRef} style={styles.body} onLayout={measure}>
        {children}
      </View>
      {overflowing ? (
        <View style={!expanded && styles.collapsedControl} testID="user-message-preview-control">
          {!expanded ? (
            <EdgeFade edge="bottom" solidFraction={0} backdrop="surface3" style={styles.fade} />
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            style={[styles.toggle, expanded && styles.expandedToggle]}
            accessibilityState={accessibilityState}
            onPress={toggle}
          >
            {t(expanded ? "turnSummary.showLess" : "turnSummary.showMore")}
          </Button>
        </View>
      ) : null}
    </View>
  );
}

export function MessageSender({
  sender,
  serverId,
}: {
  sender: AgentMessage["sender"];
  serverId?: string;
}) {
  const { t } = useTranslation();
  const host = sender.serverId ?? serverId;
  const agent = useSessionStore((state) => {
    const session = host ? state.sessions[host] : undefined;
    return session?.agents.get(sender.id) ?? session?.agentDetails.get(sender.id);
  });
  const ProviderIcon = useProviderIcon(agent?.provider ?? "", host);
  const renderProviderIcon = useCallback(
    (color: string) => <ProviderIcon size={16} color={color} />,
    [ProviderIcon],
  );
  const openSender = useCallback(() => {
    if (host) navigateToAgent({ serverId: host, agentId: sender.id });
  }, [host, sender.id]);
  return (
    <Button
      variant="ghost"
      size="sm"
      leftIcon={renderProviderIcon}
      style={styles.sender}
      textStyle={styles.senderText}
      numberOfLines={1}
      disabled={!host}
      onPress={openSender}
    >
      {t("turnSummary.sentBy", { name: agent?.title ?? sender.title ?? sender.id })}
    </Button>
  );
}

const AUTHOR_AVATAR_SIZE = 18;

/**
 * Who wrote a prompt, on the line above its bubble where `MessageSender` sits for an agent.
 * Draws nothing without an author, which is how a solo thread stays as it was.
 */
export function MessageAuthor({
  serverId,
  author,
}: {
  serverId?: string;
  author: ResolvedAuthor | null;
}) {
  if (!serverId || !author) {
    return null;
  }
  const isPlugin = author.kind === "plugin" || author.pluginId !== undefined;
  return (
    <View style={styles.author} testID="user-message-author">
      <HostAccountAvatar
        serverId={serverId}
        accountId={author.accountId}
        label={author.label}
        avatarRevision={author.avatarRevision}
        size={AUTHOR_AVATAR_SIZE}
      />
      <Text style={styles.authorName} numberOfLines={1}>
        {author.label}
      </Text>
      {isPlugin ? (
        <View style={styles.pluginBadge} testID="user-message-author-plugin-badge">
          <Text style={styles.pluginBadgeText}>Plugin</Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { flexShrink: 0 },
  author: {
    height: CONTROL_HEIGHTS.sm,
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  authorName: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  pluginBadge: {
    flexShrink: 0,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[0.5],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
  },
  pluginBadgeText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.code,
  },
  sender: { paddingRight: 0, borderRightWidth: 0, maxWidth: "100%" },
  senderText: { flexShrink: 1 },
  toggle: { alignSelf: "flex-start", paddingHorizontal: 0, minHeight: 0, borderWidth: 0 },
  expandedToggle: { marginTop: theme.spacing[2] },
  // Let the body alone size the row. Measuring overflow only changes what paints at its foot.
  collapsedControl: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: theme.colors.surface3,
  },
  fade: { position: "absolute", bottom: "100%", left: 0, right: 0, height: theme.spacing[12] },
}));
