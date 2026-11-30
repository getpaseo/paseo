import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { DismissBackdrop } from "@/components/ui/dismiss-backdrop";
import { Modal } from "@/components/ui/modal";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SearchField } from "@/components/ui/search-field";
import { useAggregatedAgents, type AggregatedAgent } from "@/hooks/use-aggregated-agents";
import { useWorkspace, useWorkspaceStructure } from "@/stores/session-store-hooks";
import { selectProjectAgentMatches } from "@/screens/workspace/project-agent-search";

const RESULT_LIMIT = 50;

export interface WorkspaceAgentSearchDialogProps {
  open: boolean;
  serverId: string;
  workspaceId: string;
  onOpenAgent: ((agentId: string) => void) | undefined;
  onClose: () => void;
}

function buildWorkspaceProjectMap(
  serverId: string,
  projects: ReturnType<typeof useWorkspaceStructure>["projects"],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const project of projects) {
    const projectIdByServer = new Map(
      project.hosts.map((host) => [host.serverId, host.projectId] as const),
    );
    const projectId = projectIdByServer.get(serverId);
    if (!projectId) {
      continue;
    }
    for (const key of project.workspaceKeys) {
      const separator = key.indexOf(":");
      if (separator <= 0 || key.slice(0, separator) !== serverId) {
        continue;
      }
      map.set(key.slice(separator + 1), projectId);
    }
  }
  return map;
}

const SearchResultRow = memo(function SearchResultRow({
  agent,
  active,
  onSelect,
}: {
  agent: AggregatedAgent;
  active: boolean;
  onSelect: (agentId: string) => void;
}) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => onSelect(agent.id), [agent.id, onSelect]);

  return (
    <PressHighlight
      accessibilityRole="button"
      onPress={handlePress}
      style={[styles.resultRow, active && styles.resultRowActive]}
      testID={"workspace-agent-search-result-" + agent.id}
    >
      <View style={styles.resultText}>
        <Text numberOfLines={1} style={styles.resultTitle}>
          {agent.title ?? agent.id.slice(0, 7)}
        </Text>
        <Text numberOfLines={1} style={styles.resultSubtitle}>
          {agent.id}
        </Text>
      </View>
      {agent.archivedAt ? (
        <Text style={styles.badge}>{t("workspace.tabs.search.archived")}</Text>
      ) : null}
    </PressHighlight>
  );
});

/**
 * A quick-open palette for the workspace's project agents, opened from the pane's search
 * button. Typing filters by title or agent id; Enter or a click opens the agent as a tab.
 */
export function WorkspaceAgentSearchDialog({
  open,
  serverId,
  workspaceId,
  onOpenAgent,
  onClose,
}: WorkspaceAgentSearchDialogProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const workspace = useWorkspace(serverId, workspaceId);
  const serverIds = useMemo(() => [serverId], [serverId]);
  const structure = useWorkspaceStructure(serverIds);
  const workspaceProjectById = useMemo(
    () => buildWorkspaceProjectMap(serverId, structure.projects),
    [serverId, structure.projects],
  );
  // Only demand the directory while the palette is open.
  const { agents } = useAggregatedAgents({ includeArchived: true, demand: open });
  const results = useMemo(
    () =>
      selectProjectAgentMatches({
        agents,
        serverId,
        workspaceId,
        projectId: workspace?.projectId,
        workspaceProjectById,
        projectRootPath: workspace?.projectRootPath,
        query,
        limit: RESULT_LIMIT,
        emptyQueryReturnsAll: true,
      }),
    [
      agents,
      serverId,
      workspace?.projectId,
      workspace?.projectRootPath,
      workspaceId,
      workspaceProjectById,
      query,
    ],
  );
  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);
  // The palette owns Escape: the focused search field must not swallow it first.
  useEffect(() => {
    if (!open) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [onClose, open]);

  const safeIndex = results.length === 0 ? 0 : Math.min(activeIndex, results.length - 1);

  const selectAgent = useCallback(
    (agentId: string) => {
      onOpenAgent?.(agentId);
      onClose();
    },
    [onClose, onOpenAgent],
  );

  const handleKeyPress = useCallback(
    (event: { nativeEvent: { key: string } }) => {
      const key = event.nativeEvent.key;
      if (key === "ArrowDown") {
        setActiveIndex((current) => Math.min(current + 1, Math.max(results.length - 1, 0)));
        return;
      }
      if (key === "ArrowUp") {
        setActiveIndex((current) => Math.max(current - 1, 0));
        return;
      }
      if (key === "Enter") {
        const target = results[safeIndex] ?? results[0];
        if (target) {
          selectAgent(target.id);
        }
      }
    },
    [results, safeIndex, selectAgent],
  );

  const handleChangeText = useCallback((value: string) => {
    setQuery(value);
    setActiveIndex(0);
  }, []);

  if (!open) {
    return null;
  }

  return (
    <Modal transparent visible onRequestClose={onClose} animationType="fade">
      <View style={styles.backdrop}>
        <DismissBackdrop label={t("workspace.tabs.search.close")} onPress={onClose} />
        <View style={styles.panel} testID="workspace-agent-search-dialog">
          <View style={styles.searchField}>
            <SearchField
              autoFocus
              value={query}
              onChangeText={handleChangeText}
              placeholder={t("workspace.tabs.search.placeholder")}
              clearAccessibilityLabel={t("workspace.tabs.search.clear")}
              fullWidth
              onKeyPress={handleKeyPress}
              testID="workspace-agent-search-input"
              clearTestID="workspace-agent-search-clear"
            />
          </View>
          <View style={styles.divider} />
          {results.length === 0 ? (
            <Text style={styles.empty}>{t("workspace.tabs.search.empty")}</Text>
          ) : (
            <ScrollView
              style={styles.results}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {results.map((agent, index) => (
                <SearchResultRow
                  key={agent.serverId + ":" + agent.id}
                  agent={agent}
                  active={index === safeIndex}
                  onSelect={selectAgent}
                />
              ))}
            </ScrollView>
          )}
          <View style={styles.footer}>
            <Text style={styles.footerText}>{t("workspace.tabs.search.hint")}</Text>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create((theme) => ({
  backdrop: {
    flex: 1,
    alignItems: "center",
    paddingTop: 110,
    paddingHorizontal: theme.spacing[6],
    backgroundColor: "rgba(0, 0, 0, 0.45)",
  },
  panel: {
    width: 560,
    maxWidth: "100%",
    maxHeight: 540,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    overflow: "hidden",
    zIndex: 2,
    elevation: 12,
  },
  searchField: {
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[3],
    paddingBottom: theme.spacing[2],
  },
  divider: {
    height: 1,
    backgroundColor: theme.colors.border,
  },
  results: {
    maxHeight: 400,
  },
  resultRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
  },
  resultRowActive: {
    backgroundColor: theme.colors.surface2,
  },
  resultText: {
    flex: 1,
    minWidth: 0,
  },
  resultTitle: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  resultSubtitle: {
    marginTop: theme.spacing[0.5],
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  badge: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  empty: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[6],
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  footer: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  footerText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
  },
}));
