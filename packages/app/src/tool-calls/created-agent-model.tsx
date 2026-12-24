import { useMemo, type ReactElement } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { McpToolIdentity, ToolCallDetail } from "@getpaseo/protocol/agent-types";
import { getPaseoToolCreatedAgentModel } from "@getpaseo/protocol/paseo-tool-presentation/index";
import type { ProviderModelReference } from "@getpaseo/protocol/provider-model";
import { useProviderIcon } from "@/components/provider-icons";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import {
  findModelByReference,
  formatShortModelLabel,
  resolveProviderSnapshotEntry,
} from "@/provider-selection/model-catalog";
import { ICON_SIZE, type Theme } from "@/styles/theme";

/**
 * The provider mark and model of the agent a tool call creates, for the end of its row. Undefined
 * for every other call, so only a row that names a model subscribes to the provider catalog.
 */
export function useCreatedAgentModel(input: {
  serverId: string | undefined;
  /** The calling agent's directory. Its composer keeps this directory's catalog loaded. */
  cwd: string | undefined;
  toolName: string;
  mcp?: McpToolIdentity;
  detail: ToolCallDetail | undefined;
}): ReactElement | undefined {
  const agentModel = getPaseoToolCreatedAgentModel(input.toolName, input.detail, input.mcp);
  const provider = agentModel?.provider;
  const model = agentModel?.model ?? null;
  const serverId = agentModel?.serverId ?? input.serverId;
  // The calling agent's directory means nothing on another host, so read that host's home catalog.
  const cwd = serverId === input.serverId ? input.cwd : undefined;
  return useMemo(
    () =>
      provider ? (
        <CreatedAgentModel serverId={serverId} cwd={cwd} provider={provider} model={model} />
      ) : undefined,
    [serverId, cwd, provider, model],
  );
}

function CreatedAgentModel({
  serverId = null,
  cwd,
  provider,
  model,
}: ProviderModelReference & { serverId?: string | null; cwd: string | undefined }) {
  const { entries } = useProvidersSnapshot(serverId, { cwd });
  const entry = resolveProviderSnapshotEntry(entries, provider);
  const providerLabel = entry?.label ?? provider;
  const modelLabel = model
    ? formatShortModelLabel(findModelByReference(entry?.models ?? null, model)?.label ?? model).name
    : null;
  return (
    <View
      style={styles.container}
      accessibilityLabel={modelLabel ? `${providerLabel} · ${modelLabel}` : providerLabel}
      testID="created-agent-model"
    >
      <View style={styles.icon}>
        <ThemedProviderIcon
          provider={provider}
          serverId={serverId}
          size={ICON_SIZE.xs}
          uniProps={mutedColorMapping}
        />
      </View>
      <Text style={styles.label} numberOfLines={1}>
        {modelLabel ?? providerLabel}
      </Text>
    </View>
  );
}

function ProviderIcon({
  provider,
  serverId,
  size,
  color = "",
}: {
  provider: string;
  serverId: string | null;
  size: number;
  color?: string;
}) {
  const Icon = useProviderIcon(provider, serverId);
  return <Icon size={size} color={color} />;
}

const ThemedProviderIcon = withUnistyles(ProviderIcon);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const styles = StyleSheet.create((theme) => ({
  // The row's title gives up its width first. The cap leaves it room beside a very long model name.
  container: {
    flexShrink: 0,
    maxWidth: "50%",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    marginLeft: theme.spacing[2],
  },
  // On web an SVG laid out directly in the row shrinks beside a capped label.
  icon: {
    flexShrink: 0,
  },
  label: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
}));
