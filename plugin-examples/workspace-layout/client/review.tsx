import { useQuery } from "@tanstack/react-query";
import {
  type PluginAgentCommandContext,
  type PluginAgentPanelProps,
  type PluginWorkspacePanelProps,
  useAgent,
  useRpc,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback } from "react";
import { Pressable, Text } from "react-native";
import { findingsRpc, type Finding } from "../shared/files";
import { useListStyles } from "./styles";

/** The agent's chat on the left, the review beside it, with Diff and Findings ready. */
export function arrangeReviewLayout({ workspaceLayout, agent }: PluginAgentCommandContext) {
  const agentTab = workspaceLayout.open({
    panelId: "paseo/agent",
    params: { agentId: agent.id },
  });
  // `paneId` is null for a tab shown over a phone's workspace. There is then no pane to split or
  // target, so the placement is left out and the default applies.
  const review = workspaceLayout.open(
    { panelId: "review", params: { agentId: agent.id } },
    {
      placement: agentTab.paneId
        ? { type: "split", paneId: agentTab.paneId, side: "right", size: 0.4 }
        : undefined,
    },
  );
  workspaceLayout.open(
    { panelId: "paseo/diff" },
    {
      placement: review.paneId ? { type: "pane", paneId: review.paneId } : undefined,
      intent: "background",
    },
  );
  // Findings only lives in the Explorer, so it needs no placement.
  workspaceLayout.open({ panelId: "findings" }, { intent: "background" });
}

export function ReviewPanel({ workspaceId, params, theme, layout }: PluginAgentPanelProps) {
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const title = useAgent(params.agentId, (agent) => agent.title);
  // The file under review opens beside the review.
  const openBeside = useCallback(
    (finding: Finding) => {
      workspaceLayout.open(fileAt(finding), { placement: { type: "beside" } });
    },
    [workspaceLayout],
  );
  return (
    <FindingList
      heading={`Reviewing ${title ?? "agent"}`}
      workspaceId={workspaceId}
      theme={theme}
      compact={layout.compact}
      onSelect={openBeside}
    />
  );
}

export function FindingsPanel({ workspaceId, theme, layout }: PluginWorkspacePanelProps) {
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  // From the Explorer, the default placement is the pane the user is working in.
  const open = useCallback(
    (finding: Finding) => {
      workspaceLayout.open(fileAt(finding));
    },
    [workspaceLayout],
  );
  return (
    <FindingList
      heading="TODO and FIXME"
      workspaceId={workspaceId}
      theme={theme}
      compact={layout.compact}
      onSelect={open}
    />
  );
}

function FindingList({
  heading,
  workspaceId,
  theme,
  compact,
  onSelect,
}: {
  heading: string;
  workspaceId: string;
  theme: PluginWorkspacePanelProps["theme"];
  compact: boolean;
  onSelect(finding: Finding): void;
}) {
  const styles = useListStyles(theme, compact);
  const cwd = useWorkspace(workspaceId, (workspace) => workspace.directory);
  const listFindings = useRpc(findingsRpc);
  const query = useQuery({
    queryKey: ["findings", cwd],
    queryFn: () => listFindings({ cwd: cwd ?? "" }),
    enabled: Boolean(cwd),
  });
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.title}>{heading}</Text>
      {query.error ? <Text style={styles.muted}>{query.error.message}</Text> : null}
      {query.data?.findings.length === 0 ? <Text style={styles.muted}>No findings</Text> : null}
      {query.data?.findings.map((finding) => (
        <FindingRow
          key={`${finding.path}:${finding.line}`}
          finding={finding}
          styles={styles}
          onSelect={onSelect}
        />
      ))}
    </ScrollView>
  );
}

function FindingRow({
  finding,
  styles,
  onSelect,
}: {
  finding: Finding;
  styles: ReturnType<typeof useListStyles>;
  onSelect(finding: Finding): void;
}) {
  const press = useCallback(() => onSelect(finding), [onSelect, finding]);
  return (
    <Pressable accessibilityRole="button" onPress={press}>
      <Text style={styles.text}>{finding.text}</Text>
      <Text style={styles.muted}>
        {finding.path}:{finding.line}
      </Text>
    </Pressable>
  );
}

function fileAt(finding: Finding) {
  return { panelId: "paseo/file", params: { path: finding.path, lineStart: finding.line } };
}
