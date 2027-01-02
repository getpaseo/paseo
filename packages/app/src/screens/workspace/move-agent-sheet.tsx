import { useStableEvent } from "@/hooks/use-stable-event";
import { useMemo, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { createCardRowGeometry } from "@/components/ui/control-geometry";
import { useToast } from "@/contexts/toast-context";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useTimeAgo } from "@/hooks/use-time-ago";
import { selectWorkspaceBucket } from "@/stores/session-agent-index";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { findPaneById } from "@/stores/workspace-layout-actions";
import {
  selectFocusedPaneId,
  selectPaneTabs,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { shortenPath } from "@/utils/shorten-path";
import { settingsStyles } from "@/styles/settings";
import type { WorkspaceRef } from "@/workspace/ref";
import { compactPathTail, listMovableAgents, pickDefaultAgentId } from "./move-agent-candidates";

export function MoveAgentSheet({
  agentId: fixedAgentId,
  workspace: { serverId, workspaceId: sourceWorkspaceId },
  onClose,
}: {
  /** Set when opened from a tab. Without it, the sheet offers the workspace's conversations. */
  agentId?: string;
  workspace: WorkspaceRef;
  onClose: () => void;
}) {
  const client = useHostRuntimeClient(serverId);
  const toast = useToast();
  const { t } = useTranslation();
  const workspaces = useSessionStore((state) => state.sessions[serverId]?.workspaces);
  const agentIndex = useSessionStore((state) => state.sessions[serverId]?.agentIndex);
  const agents = useSessionStore((state) => state.sessions[serverId]?.agents);
  const candidates = useMemo(() => {
    if (fixedAgentId) {
      const agent = agents?.get(fixedAgentId);
      return agent ? [agent] : [];
    }
    return listMovableAgents(
      agentIndex && selectWorkspaceBucket(agentIndex, sourceWorkspaceId)?.values(),
    );
  }, [fixedAgentId, agents, agentIndex, sourceWorkspaceId]);
  // Chosen once, so live activity cannot move the selection under the user.
  const [agentId, setAgentId] = useState(
    () =>
      fixedAgentId ??
      pickDefaultAgentId(candidates, focusedAgentId(`${serverId}:${sourceWorkspaceId}`)),
  );
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string>();
  const [phase, setPhase] = useState<"select" | "waiting" | "moving">("select");
  const [error, setError] = useState<string>();
  const cancelled = useRef(false);
  useEffect(() => {
    cancelled.current = false;
    return () => {
      cancelled.current = true;
    };
  }, []);
  const destinations = Array.from(workspaces?.values() ?? []).filter(
    (w) => w.id !== sourceWorkspaceId && !w.archivingAt && !w.background && w.workspaceDirectory,
  );
  const matches = destinations.filter((w) =>
    [w.title, w.name, w.projectDisplayName, w.workspaceDirectory].some((field) =>
      field?.toLowerCase().includes(search.trim().toLowerCase()),
    ),
  );
  const destination = matches.find((w) => w.id === selected);
  const close = useStableEvent(() => {
    if (phase === "moving") return;
    cancelled.current = true;
    onClose();
  });
  const move = useStableEvent(async () => {
    if (!agentId || !destination || phase !== "select") return;
    if (!client) {
      setError(t("workspace.terminal.hostDisconnected"));
      return;
    }
    const workspaceId = destination.id;
    setError(undefined);
    try {
      if (
        useSessionStore.getState().sessions[serverId]?.agents.get(agentId)?.status === "running"
      ) {
        setPhase("waiting");
        const result = await client.waitForFinish(agentId, 300000);
        if (cancelled.current) return;
        if (result.status !== "idle")
          throw new Error(result.error ?? t("workspace.tabs.menu.moveBusy"));
      }
      setPhase("moving");
      await client.moveAgentToWorkspace({ agentId, sourceWorkspaceId, workspaceId });
      if (cancelled.current) return;
      onClose();
      navigateToWorkspace({ serverId, workspaceId, target: { kind: "agent", agentId } });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (cancelled.current) {
        toast.error(message);
        return;
      }
      setError(message);
      setPhase("select");
    }
  });
  const selectAgent = useStableEvent((id: string) => {
    setAgentId(id);
    setError(undefined);
  });
  const select = useStableEvent((id: string) => {
    setSelected(id);
    setError(undefined);
  });
  const header = useMemo(
    () => ({
      title: t("workspace.tabs.menu.moveAgent"),
      search:
        phase === "select"
          ? { onChange: setSearch, placeholder: t("common.placeholders.search") }
          : undefined,
    }),
    [t, phase],
  );
  const footer = useMemo(
    () =>
      phase === "waiting" ? (
        <Button variant="outline" onPress={close}>
          {t("common.actions.cancel")}
        </Button>
      ) : (
        <Button
          style={styles.button}
          variant="default"
          disabled={!agentId || !destination || phase !== "select"}
          onPress={move}
          testID="move-agent-confirm"
        >
          {phase === "moving" ? t("common.states.loading") : t("workspace.tabs.menu.moveConfirm")}
        </Button>
      ),
    [t, phase, close, move, agentId, destination],
  );
  return (
    <AdaptiveModalSheet
      visible
      onClose={close}
      header={header}
      desktopMaxWidth={480}
      testID="move-agent-sheet"
      footer={footer}
    >
      <Text style={styles.hint}>
        {phase === "waiting"
          ? t("workspace.tabs.menu.moveWaiting")
          : t("workspace.tabs.menu.moveHint")}
      </Text>
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      <Text style={styles.section}>{t("workspace.tabs.menu.moveSource")}</Text>
      <View style={styles.sources}>
        <View style={settingsStyles.card} accessibilityRole="radiogroup">
          {candidates.map((agent, i) => (
            <AgentRow
              key={agent.id}
              agent={agent}
              first={i === 0}
              checked={agent.id === agentId}
              selectable={candidates.length > 1}
              disabled={phase !== "select"}
              select={selectAgent}
            />
          ))}
        </View>
      </View>
      <Text style={styles.section}>{t("workspace.tabs.menu.moveDestination")}</Text>
      {matches.length === 0 ? (
        <Text style={styles.name}>
          {destinations.length ? t("common.empty.noResults") : t("workspace.tabs.menu.moveEmpty")}
        </Text>
      ) : (
        <View style={settingsStyles.card} accessibilityRole="radiogroup">
          {matches.map((w, i) => (
            <WorkspaceRow
              key={w.id}
              workspace={w}
              first={i === 0}
              checked={w.id === selected}
              disabled={phase !== "select"}
              select={select}
            />
          ))}
        </View>
      )}
    </AdaptiveModalSheet>
  );
}

function focusedAgentId(workspaceKey: string): string | null {
  const state = useWorkspaceLayoutStore.getState();
  const paneId = selectFocusedPaneId(state, workspaceKey);
  const layout = state.layoutByWorkspace[workspaceKey];
  if (!paneId || !layout) return null;
  const tabId = findPaneById(layout.root, paneId)?.focusedTabId;
  const target = selectPaneTabs(state, workspaceKey, paneId).find((t) => t.tabId === tabId)?.target;
  return target?.kind === "agent" ? target.agentId : null;
}

function AgentRow({
  agent,
  first,
  checked,
  selectable,
  disabled,
  select,
}: {
  agent: Agent;
  first: boolean;
  checked: boolean;
  selectable: boolean;
  disabled: boolean;
  select: (id: string) => void;
}) {
  const { t } = useTranslation();
  const lastActive = useTimeAgo(agent.lastActivityAt);
  return (
    <ChoiceRow
      id={agent.id}
      label={agent.title || t("workspace.tabs.fallback.agent")}
      detail={lastActive}
      first={first}
      checked={checked}
      selectable={selectable}
      disabled={disabled}
      select={select}
      testID={`move-agent-source-${agent.id}`}
    />
  );
}

function WorkspaceRow({
  workspace: w,
  first,
  checked,
  disabled,
  select,
}: {
  workspace: WorkspaceDescriptor;
  first: boolean;
  checked: boolean;
  disabled: boolean;
  select: (id: string) => void;
}) {
  const label = [w.projectCustomName || w.projectDisplayName, w.title || w.name]
    .filter((s, j, all) => s && all.indexOf(s) === j)
    .join(" / ");
  return (
    <ChoiceRow
      id={w.id}
      label={label}
      detail={compactPathTail(shortenPath(w.workspaceDirectory))}
      first={first}
      checked={checked}
      selectable
      disabled={disabled}
      select={select}
      testID={`move-agent-destination-${w.id}`}
    />
  );
}

function ChoiceRow({
  id,
  label,
  detail,
  first,
  checked,
  selectable,
  disabled,
  select,
  testID,
}: {
  id: string;
  label: string;
  detail: string;
  first: boolean;
  checked: boolean;
  /** A lone choice is shown without a radio: there is nothing to pick. */
  selectable: boolean;
  disabled: boolean;
  select: (id: string) => void;
  testID: string;
}) {
  const state = useMemo(() => ({ checked }), [checked]);
  const press = useStableEvent(() => select(id));
  const rowStyle = useMemo(() => [styles.row, first ? null : settingsStyles.rowBorder], [first]);
  const text = (
    <View style={styles.detail}>
      <Text style={styles.name} numberOfLines={1}>
        {label}
      </Text>
      <Text style={styles.path} numberOfLines={1}>
        {detail}
      </Text>
    </View>
  );
  if (!selectable) {
    return (
      <View style={rowStyle} testID={testID}>
        {text}
      </View>
    );
  }
  return (
    <PressHighlight
      style={rowStyle}
      accessibilityRole="radio"
      accessibilityState={state}
      aria-checked={checked}
      accessibilityLabel={`${label}, ${detail}`}
      disabled={disabled}
      onPress={press}
      testID={testID}
    >
      <View style={styles.radio}>{checked ? <View style={styles.dot} /> : null}</View>
      {text}
    </PressHighlight>
  );
}
const styles = StyleSheet.create((theme) => ({
  button: { flex: 1 },
  row: { ...createCardRowGeometry(theme), gap: theme.spacing[3] },
  radio: {
    width: 18,
    height: 18,
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderColor: theme.colors.border,
    alignItems: "center",
    justifyContent: "center",
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foreground,
  },
  detail: { flex: 1 },
  name: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  path: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  section: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginBottom: theme.spacing[2],
  },
  sources: { marginBottom: theme.spacing[4] },
  hint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    marginBottom: theme.spacing[3],
  },
  error: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.base,
    marginBottom: theme.spacing[3],
  },
}));
