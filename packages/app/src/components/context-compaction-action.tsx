import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { View } from "react-native";
import { useAgentCommandsQuery } from "@/agent-commands";
import { Button } from "@/components/ui/button";
import { useToast } from "@/contexts/toast-context";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { selectAgentTurnPresentation, useSessionStore } from "@/stores/session-store";

const COMPACT_COMMAND = "compact";

export function ContextCompactionAction({
  serverId,
  agentId,
}: {
  serverId: string;
  agentId: string;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { commands } = useAgentCommandsQuery({ serverId, agentId });
  const isRunning = useSessionStore(
    (state) => selectAgentTurnPresentation(state.sessions[serverId], agentId).isActive,
  );
  const isCompacting = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const latestCompaction =
      session?.agentStreamHead.get(agentId)?.findLast((item) => item.kind === "compaction") ??
      session?.agentStreamTail.get(agentId)?.findLast((item) => item.kind === "compaction");
    return latestCompaction?.status === "loading";
  });
  const mutationKey = useMemo(() => ["context-compaction", serverId, agentId], [serverId, agentId]);
  const queryClient = useQueryClient();
  const isSending = useIsMutating({ mutationKey, exact: true }) > 0;
  const { mutate } = useMutation({
    mutationKey,
    mutationFn: async () => {
      if (!client) throw new Error(t("common.errors.daemonClientUnavailable"));
      // Send the provider command without submitting or replacing the user's draft.
      await client.sendAgentMessage(agentId, `/${COMPACT_COMMAND}`);
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : t("contextWindow.compactFailed"));
    },
  });

  const compact = useCallback(() => {
    if (queryClient.isMutating({ mutationKey, exact: true }) === 0) mutate();
  }, [mutationKey, mutate, queryClient]);

  if (!commands.some((command) => command.name === COMPACT_COMMAND && command.kind === "command")) {
    return null;
  }

  return (
    <View style={styles.footer}>
      <Button
        variant="outline"
        style={styles.button}
        testID="context-window-compact"
        disabled={!client || !isConnected || isRunning}
        loading={isSending || isCompacting}
        onPress={compact}
      >
        {t("contextWindow.compact")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
    paddingTop: theme.spacing[2],
  },
  button: { alignSelf: "flex-start" },
}));
