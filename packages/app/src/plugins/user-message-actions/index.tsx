import type {
  PluginUserMessage,
  PluginUserMessageActionContribution,
} from "@getpaseo/plugin/client";
import type { UserMessageAuthor } from "@getpaseo/protocol/agent-types";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { useCallback, useMemo, useState } from "react";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useToast } from "@/contexts/toast-api-context";
import { ICON_SIZE } from "@/styles/theme";
import { createPluginAgentActionContext } from "../actions";
import { createPluginClientStateSource } from "../client-state/source";
import { PluginIconView } from "../icons";
import { renderNothing } from "../item-host";
import { createPluginNavigation } from "../navigation";
import { useInstalledPlugins } from "../registry";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import type { UserMessageImageAttachment } from "@/types/stream";
import type { InstalledPlugin } from "../types";

// The row is as tall as Paseo's own buttons in it. The reach around each one stops at its neighbour.
const BUTTON_SIZE = 24;
const BUTTON_HIT_SLOP = { top: 10, bottom: 10, left: 4, right: 4 };

const ThemedPluginIconView = withUnistyles(PluginIconView);

interface UserMessageActionTarget {
  plugin: InstalledPlugin;
  action: PluginUserMessageActionContribution;
}

/** A plugin's copy of the row's message: what it needs to name and find it, and nothing of the app's own. */
export function toPluginUserMessage(row: {
  messageId: string;
  clientMessageId: string | undefined;
  text: string;
  images: readonly UserMessageImageAttachment[];
  attachments: readonly AgentAttachment[];
  timestamp: number;
  author: UserMessageAuthor | undefined;
}): PluginUserMessage {
  return {
    messageId: row.messageId,
    clientMessageId: row.clientMessageId,
    text: row.text,
    fileNames: [
      ...row.images.map((image) => image.fileName || "image"),
      ...row.attachments.map(
        (attachment) =>
          ("fileName" in attachment && attachment.fileName) ||
          ("title" in attachment && attachment.title) ||
          attachment.type,
      ),
    ],
    sentAt: new Date(row.timestamp),
    author: row.author && { accountId: row.author.accountId, label: row.author.label },
  };
}

function isActionVisible(
  { plugin, action }: UserMessageActionTarget,
  agentId: string,
  message: PluginUserMessage,
): boolean {
  if (!action.isVisible) return true;
  try {
    return action.isVisible({ agentId, message }) === true;
  } catch (error) {
    console.warn(`[Plugins] isVisible failed for ${plugin.id}/${action.id}`, error);
    return false;
  }
}

/**
 * Plugin buttons in the row under a person's own message. Mount it only while that row shows, so a
 * long chat costs nothing for the messages nobody points at.
 */
export function PluginUserMessageActions({
  serverId,
  agentId,
  message,
}: {
  serverId: string;
  agentId: string;
  message: PluginUserMessage;
}) {
  const installed = useInstalledPlugins();
  const targets = useMemo<UserMessageActionTarget[]>(
    () =>
      installed
        .filter((plugin) => plugin.serverId === serverId)
        .flatMap((plugin) => plugin.userMessageActions.map((action) => ({ plugin, action })))
        .filter((target) => isActionVisible(target, agentId, message)),
    [agentId, installed, message, serverId],
  );
  return targets.map(({ plugin, action }) => (
    <SurfaceErrorBoundary
      key={`${plugin.id}/${action.id}`}
      installation={plugin}
      Surface={action}
      renderError={renderNothing}
    >
      <UserMessageActionButton
        plugin={plugin}
        action={action}
        agentId={agentId}
        message={message}
      />
    </SurfaceErrorBoundary>
  ));
}

function UserMessageActionButton({
  plugin,
  action,
  agentId,
  message,
}: UserMessageActionTarget & { agentId: string; message: PluginUserMessage }) {
  const toast = useToast();
  const [pending, setPending] = useState(false);
  const title = plugin.i18n.resolve(action.title, plugin.locale);
  const press = useCallback(async () => {
    const state = createPluginClientStateSource(plugin.serverId);
    const workspaceId = state.getAgent(agentId)?.workspaceId;
    if (!workspaceId) return;
    const context = createPluginAgentActionContext({
      plugin,
      navigation: createPluginNavigation({ serverId: plugin.serverId, workspaceId }),
      state,
      workspaceId,
      agentId,
    });
    if (!context) return;
    setPending(true);
    try {
      await action.onPress({ ...context, message });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setPending(false);
    }
  }, [action, agentId, message, plugin, toast]);

  return (
    <ToolbarButton
      label={title}
      tooltipSide="top"
      hitSlop={BUTTON_HIT_SLOP}
      style={styles.button}
      onPress={press}
      disabled={pending}
      testID={`user-message-action-${plugin.id}-${action.id}`}
    >
      <ThemedPluginIconView
        icon={action.icon}
        size={ICON_SIZE.sm}
        uniProps={mutedIconColorMapping}
      />
    </ToolbarButton>
  );
}

const styles = StyleSheet.create({
  button: { width: BUTTON_SIZE, height: BUTTON_SIZE },
});
