import type { AgentChatProps } from "@getpaseo/plugin/client/ui";
import { useCallback, useId, useMemo } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useClaimFocusProps } from "@/components/claim-focus";
import { LocalComposerEditingScope } from "@/composer/editing-session";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  AgentPanelContent,
  type ConversationSurface,
  type EmbeddedComposer,
} from "@/panels/agent-panel";
import { createPaneFocusContextValue, PaneFocusProvider } from "@/panels/pane-context";
import { RetainedChatContent } from "@/panels/retained-chat-content";
import { useSessionStore } from "@/stores/session-store";
import { useViewedAgent } from "@/timeline/use-viewed-agent";
import { openWorkspaceExplorerDirectory } from "@/file-explorer/workspace-tree";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import { parseWorkspaceRef } from "@/workspace/ref";
import { useEmbedFocus, useEmbedSurfaceActive } from "./focus";

export type { EmbeddedComposer } from "@/panels/agent-panel";

export interface AgentEmbedProps {
  serverId: string;
  agentId: string;
  /** `null` shows the conversation without a composer. */
  composer: EmbeddedComposer | null;
  renderPreviewHeader?: AgentChatProps["renderPreviewHeader"];
  testID?: string;
}

/**
 * An agent's conversation outside the workspace: the agent tab's own chain, with its loading,
 * catch-up, error and archived states, and no tab chrome.
 *
 * The embed is a viewer like the workspace sheet, so the agent's timeline stays live while it is
 * mounted and shares the tab's observation when the agent is also open in a tab.
 *
 * Several embeds can share a screen. Like workspace panes, the one the user last pressed owns the
 * composer's key handlers, and only while its pane or screen is the one in front. Each embed edits
 * in its own composer session, even inside a workspace panel that has one of its own.
 */
export function AgentEmbed({
  serverId,
  agentId,
  composer,
  renderPreviewHeader,
  testID,
}: AgentEmbedProps) {
  const viewerId = `embed:${useId()}`;
  useViewedAgent({ sourceId: viewerId, serverId, agentId });
  const isSurfaceActive = useEmbedSurfaceActive();
  const { isFocused, claim } = useEmbedFocus(viewerId);
  const claimProps = useClaimFocusProps(claim);
  const isPaneFocused = composer !== null && isSurfaceActive && isFocused;
  const surface = useMemo<ConversationSurface>(
    () => ({
      kind: "embed",
      id: viewerId,
      composer,
      renderPreviewHeader,
      isActive: isSurfaceActive,
      claimFocus: claim,
    }),
    [claim, composer, isSurfaceActive, renderPreviewHeader, viewerId],
  );
  const focus = useMemo(
    () => createPaneFocusContextValue({ isWorkspaceFocused: isSurfaceActive, isPaneFocused }),
    [isPaneFocused, isSurfaceActive],
  );
  const target = useMemo(() => ({ kind: "agent" as const, agentId }), [agentId]);
  const workspaceId = useSessionStore((state) => {
    const session = state.sessions[serverId];
    return (
      session?.agents.get(agentId)?.workspaceId ??
      session?.agentDetails.get(agentId)?.workspaceId ??
      null
    );
  });
  const workspace = parseWorkspaceRef({ serverId, workspaceId });
  const isCompact = useIsCompactFormFactor();
  const openOutsideDirectory = useOpenOutsideWorkspaceFolder(serverId);
  const openWorkspaceDirectory = useCallback(
    (directoryPath: string) => {
      if (!workspace) return;
      openWorkspaceExplorerDirectory({
        workspace,
        directoryPath,
        isCompact,
        onOutsideDirectory: openOutsideDirectory,
      });
    },
    [isCompact, openOutsideDirectory, workspace],
  );

  return (
    <View {...claimProps} style={styles.root} testID={testID}>
      <PaneFocusProvider value={focus}>
        {/* Keyed like a pane's session, which follows its target. */}
        <LocalComposerEditingScope key={agentId}>
          <RetainedChatContent>
            <AgentPanelContent
              serverId={serverId}
              workspace={workspace}
              target={target}
              surface={surface}
              isPaneFocused={isPaneFocused}
              onOpenWorkspaceDirectory={workspace ? openWorkspaceDirectory : undefined}
            />
          </RetainedChatContent>
        </LocalComposerEditingScope>
      </PaneFocusProvider>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0 },
});
