import { useQuery } from "@tanstack/react-query";
import {
  type PluginLayoutTab,
  type PluginWorkspaceLayoutState,
  type PluginWorkspacePanelProps,
  useRpc,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo } from "react";
import { Pressable, Text } from "react-native";
import { outlineRpc, type Heading } from "../shared/files";
import { useListStyles } from "./styles";

/** The file the user is looking at: the focused pane's, or the sheet over the workspace. */
function focusedFilePath(state: PluginWorkspaceLayoutState): string | null {
  const focused: PluginLayoutTab | undefined = state.tabs.find(
    (tab) => tab.id === state.focusedTabId,
  );
  return focused?.panelId === "paseo/file" ? String(focused.params.path) : null;
}

export function OutlinePanel({ workspaceId, theme, layout }: PluginWorkspacePanelProps) {
  const styles = useListStyles(theme, layout.compact);
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  // Re-renders only when the focused file changes.
  const path = useWorkspaceLayout(workspaceId, focusedFilePath);
  const cwd = useWorkspace(workspaceId, (workspace) => workspace.directory);
  const readOutline = useRpc(outlineRpc);
  const query = useQuery({
    queryKey: ["outline", cwd, path],
    queryFn: () => readOutline({ cwd: cwd ?? "", path: path ?? "" }),
    enabled: Boolean(cwd && path),
  });
  // Reveals the open tab, which receives the new line.
  const openHeading = useCallback(
    (heading: Heading) => {
      if (!path) return;
      workspaceLayout.open({ panelId: "paseo/file", params: { path, lineStart: heading.line } });
    },
    [workspaceLayout, path],
  );
  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      testID="workspace-layout-outline"
    >
      <Text style={styles.title}>{path ?? "Focus a file to see its outline"}</Text>
      {query.error ? <Text style={styles.muted}>{query.error.message}</Text> : null}
      {query.data?.headings.length === 0 ? <Text style={styles.muted}>No headings</Text> : null}
      {query.data?.headings.map((heading) => (
        <HeadingRow key={heading.line} heading={heading} styles={styles} onSelect={openHeading} />
      ))}
    </ScrollView>
  );
}

function HeadingRow({
  heading,
  styles,
  onSelect,
}: {
  heading: Heading;
  styles: ReturnType<typeof useListStyles>;
  onSelect(heading: Heading): void;
}) {
  const textStyle = useMemo(
    () => [styles.text, { paddingLeft: (heading.level - 1) * 12 }],
    [styles.text, heading.level],
  );
  const press = useCallback(() => onSelect(heading), [onSelect, heading]);
  return (
    <Pressable accessibilityRole="button" onPress={press}>
      <Text style={textStyle}>{heading.title}</Text>
    </Pressable>
  );
}
