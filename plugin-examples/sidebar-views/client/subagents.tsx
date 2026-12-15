import { Component, useCallback, useMemo, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  useAgents,
  useHosts,
  useProviderSubagent,
  useProviderSubagents,
  type AgentRef,
  type PluginSidebarViewProps,
  type ProviderSubagentRef,
} from "@getpaseo/plugin/client";
import { AgentRow, Heading } from "./rows";

// Reading a host that cannot list subagents throws. This keeps the other hosts on screen.
class SubagentsError extends Component<
  { children: ReactNode; view: PluginSidebarViewProps },
  { error: Error | null }
> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    const { error } = this.state;
    return error ? <Heading title={error.message} view={this.props.view} /> : this.props.children;
  }
}
function SubagentRow({
  reference,
  view,
}: {
  reference: ProviderSubagentRef;
  view: PluginSidebarViewProps;
}) {
  const subagent = useProviderSubagent(reference);
  const open = useCallback(
    () => view.navigation.openProviderSubagent(reference),
    [view.navigation, reference],
  );
  const title = useMemo(
    () => ({ color: view.theme.colors.foreground, fontSize: 12, lineHeight: 16 }),
    [view.theme],
  );
  const detail = useMemo(
    () => ({ color: view.theme.colors.foregroundMuted, fontSize: 11 }),
    [view.theme],
  );
  if (!subagent) return null;
  // The task tells apart subagents of the same type, so it names the row as in the chat.
  const name = subagent.description ?? subagent.title ?? subagent.provider;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open subagent ${name}`}
      onPress={open}
      style={rowStyle}
    >
      <Text numberOfLines={1} style={title}>
        {name}
      </Text>
      {subagent.subtitle ? (
        <Text numberOfLines={1} style={detail}>
          {subagent.subtitle}
        </Text>
      ) : null}
    </Pressable>
  );
}
function WorkingAgent({ reference, view }: { reference: AgentRef; view: PluginSidebarViewProps }) {
  const subagents = useProviderSubagents({
    hosts: [reference.hostId],
    // Leave out subagents that another subagent started, as the chat's own list does.
    where: (item) => item.agent.key === reference.key && item.parentSubagentId === null,
    orderBy: "createdAt",
  });
  if (subagents.length === 0) return null;
  return (
    <View>
      <AgentRow reference={reference} view={view} />
      <Heading title={`${subagents.length} working`} view={view} />
      {subagents.map((subagent) => (
        <SubagentRow key={subagent.key} reference={subagent} view={view} />
      ))}
    </View>
  );
}
function HostSubagents({ hostId, view }: { hostId: string; view: PluginSidebarViewProps }) {
  const agents = useAgents({ hosts: [hostId], orderBy: "createdAt" });
  return (
    <SubagentsError view={view}>
      {agents.map((reference) => (
        <WorkingAgent key={reference.key} reference={reference} view={view} />
      ))}
    </SubagentsError>
  );
}
export function Subagents(view: PluginSidebarViewProps) {
  const hosts = useHosts();
  return (
    <ScrollView>
      {hosts.map((host) => (
        <View key={host.serverId}>
          <Heading title={host.label} view={view} />
          {/* Connecting again clears an update-host error, since the host may be newer now. */}
          <HostSubagents key={host.status} hostId={host.serverId} view={view} />
        </View>
      ))}
    </ScrollView>
  );
}
const rowStyle = {
  minHeight: 28,
  paddingLeft: 24,
  paddingRight: 12,
  paddingVertical: 4,
  justifyContent: "center",
} as const;
