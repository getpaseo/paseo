import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import Eye from "lucide-react-native/icons/eye";
import Folder from "lucide-react-native/icons/folder";
import Lock from "lucide-react-native/icons/lock";
import Plus from "lucide-react-native/icons/plus";
import Settings2 from "lucide-react-native/icons/settings-2";
import Sparkles from "lucide-react-native/icons/sparkles";
import ImportIcon from "lucide-react-native/icons/import";
import Brain from "lucide-react-native/icons/brain";
import Send from "lucide-react-native/icons/send";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { DensityIcon } from "@/components/ui/density-icon";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SidebarInlineChevron } from "@/components/sidebar/sidebar-group-header";
import { AgentProfileGlyph } from "@/agent-profiles";
import type {
  SidebarProjectEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/sidebar-workspaces-view-model";
import { usePendingArchiveAgentKeys } from "@/hooks/use-archive-agent";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import {
  navigateToWorkspace,
  useActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { refreshProviderSubagents, useProviderSubagentStore } from "@/subagents/provider-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { agentExpandKey, projectExpandKey, useBotTreeExpandStore } from "./bot-tree-expand-store";
import type { BotTreeAncestorKeys } from "./bot-tree-expand-store";
import {
  buildBotSidebarTreeModel,
  type BotSidebarTreeAgentNode,
  type BotSidebarTreeBotNode,
  type BotSidebarTreeModel,
  type BotSidebarTreeProjectNode,
  type BotSidebarTreeSubagentNode,
} from "./bot-tree-model";

export interface BotSidebarTreeProps {
  serverId: string | null;
  bots: readonly AgentProfile[];
  projects: readonly SidebarProjectEntry[];
  unownedWorkspaces: readonly SidebarWorkspacePlacement[];
  leading?: ReactNode;
  onNewBotManual: () => void;
  onNewBotWithBuilder: () => void;
  onImportBot: () => void;
  onEditBot: (bot: AgentProfile) => void;
  onInspectLockedBot: (bot: AgentProfile) => void;
  onStartNewSession: (input: { botId: string; projectId?: string; noProject?: boolean }) => void;
  onBeforeNavigate?: () => void;
  onBotAction: (action: BotSidebarAction) => void;
}

export type BotSidebarAction =
  | { type: "memory"; bot: AgentProfile; projectId?: string; projectName?: string }
  | { type: "triggers"; bot: AgentProfile }
  | {
      type: "handoff";
      source: { serverId: string; agentId: string; workspaceId: string };
    };

interface BotRowToggleProps {
  bot: BotSidebarTreeBotNode;
  expanded: boolean;
  onToggle: (botId: string) => void;
}

interface ProjectRowToggleProps {
  botId: string;
  project: BotSidebarTreeProjectNode;
  expanded: boolean;
}

interface AgentRowToggleProps {
  agent: BotSidebarTreeAgentNode;
  active: boolean;
  onBeforeNavigate?: () => void;
}

export function BotSidebarTree({
  serverId,
  bots,
  projects,
  unownedWorkspaces,
  leading,
  onNewBotManual,
  onNewBotWithBuilder,
  onImportBot,
  onEditBot,
  onInspectLockedBot,
  onStartNewSession,
  onBeforeNavigate,
  onBotAction,
}: BotSidebarTreeProps) {
  const { t } = useTranslation();
  const sessions = useSessionStore((state) => state.sessions);
  const providerDescriptors = useProviderSubagentStore((state) => state.descriptors);
  const hiddenProviderSubagentKeys = useProviderSubagentStore((state) => state.hiddenFromTrack);
  const pendingArchiveIds = usePendingArchiveAgentKeys();
  const expandedBotIds = useBotTreeExpandStore((state) => state.expandedBotIds);
  const expandedProjectKeys = useBotTreeExpandStore((state) => state.expandedProjectKeys);
  const expandedAgentKeys = useBotTreeExpandStore((state) => state.expandedAgentKeys);
  const activeWorkspaceSelection = useActiveWorkspaceSelection();
  const focusedAgentId = useWorkspaceLayoutStore((state) => {
    if (!activeWorkspaceSelection) return null;
    const workspaceKey = `${activeWorkspaceSelection.serverId}:${activeWorkspaceSelection.workspaceId}`;
    const layout = state.layoutByWorkspace[workspaceKey];
    if (!layout) return null;
    const target = deriveWorkspacePaneState({
      layout,
      tabs: state.getWorkspaceTabs(workspaceKey),
    }).activeTab?.descriptor.target;
    return target?.kind === "agent" ? target.agentId : null;
  });
  const model = useMemo(
    () =>
      buildBotSidebarTreeModel({
        serverId,
        bots,
        projects,
        unownedWorkspaces,
        sessions,
        providerSubagents: {
          descriptors: providerDescriptors,
          hiddenFromTrack: hiddenProviderSubagentKeys,
        },
        pendingArchiveIds,
        activeAgentIds: focusedAgentId ? new Set([focusedAgentId]) : undefined,
      }),
    [
      bots,
      focusedAgentId,
      hiddenProviderSubagentKeys,
      pendingArchiveIds,
      projects,
      providerDescriptors,
      serverId,
      sessions,
      unownedWorkspaces,
    ],
  );

  const activeWorkspaceAgentIds = useMemo(
    () =>
      activeWorkspaceSelection
        ? findAgentsInWorkspace(
            model.bots,
            activeWorkspaceSelection.serverId,
            activeWorkspaceSelection.workspaceId,
          )
        : EMPTY_ACTIVE_AGENT_IDS,
    [activeWorkspaceSelection, model],
  );

  useAutoExpandActiveAgents(model, activeWorkspaceSelection, focusedAgentId);
  useRefreshProviderSubagents(serverId, sessions);

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>{t("sidebar.view.bots.title", "Bots")}</Text>
        <View style={styles.headerActions}>
          <IconAction
            label={t("sidebar.view.bots.newBot", "New Bot")}
            icon={Plus}
            testID="sidebar-bot-new"
            onPress={onNewBotManual}
          />
          <IconAction
            label={t("botEnhancements.workshop.import")}
            icon={ImportIcon}
            testID="sidebar-bot-import"
            onPress={onImportBot}
          />
          <IconAction
            label={t("sidebar.view.bots.createWithBuilder", "Bot Builder")}
            icon={Sparkles}
            testID="sidebar-bot-builder"
            onPress={onNewBotWithBuilder}
          />
        </View>
      </View>
      <ScrollView contentContainerStyle={styles.content}>
        {leading}
        {model.bots.map((bot) => (
          <BotSection
            key={bot.id}
            bot={bot}
            projects={projects}
            expanded={expandedBotIds.has(bot.id)}
            expandedProjectKeys={expandedProjectKeys}
            expandedAgentKeys={expandedAgentKeys}
            activeAgentIds={activeWorkspaceAgentIds}
            onEditBot={onEditBot}
            onInspectLockedBot={onInspectLockedBot}
            onStartNewSession={onStartNewSession}
            onBeforeNavigate={onBeforeNavigate}
            serverId={serverId}
            onBotAction={onBotAction}
          />
        ))}
      </ScrollView>
    </View>
  );
}

function BotSection({
  bot,
  projects,
  expanded,
  expandedProjectKeys,
  expandedAgentKeys,
  activeAgentIds,
  onEditBot,
  onInspectLockedBot,
  onStartNewSession,
  onBeforeNavigate,
  serverId,
  onBotAction,
}: {
  bot: BotSidebarTreeBotNode;
  projects: readonly SidebarProjectEntry[];
  expanded: boolean;
  expandedProjectKeys: ReadonlySet<string>;
  expandedAgentKeys: ReadonlySet<string>;
  activeAgentIds: ReadonlySet<string>;
  onEditBot: (bot: AgentProfile) => void;
  onInspectLockedBot: (bot: AgentProfile) => void;
  onStartNewSession: BotSidebarTreeProps["onStartNewSession"];
  onBeforeNavigate?: () => void;
  serverId: string | null;
  onBotAction: BotSidebarTreeProps["onBotAction"];
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.botBlock}>
      <BotRow
        bot={bot}
        projects={projects}
        expanded={expanded}
        onEdit={bot.locked ? onInspectLockedBot : onEditBot}
        onStartNewSession={onStartNewSession}
        onBotAction={onBotAction}
      />
      {expanded
        ? bot.projects.map((project) => (
            <ProjectSection
              key={project.key}
              bot={bot}
              project={project}
              expanded={expandedProjectKeys.has(projectExpandKey(bot.id, project.key))}
              expandedAgentKeys={expandedAgentKeys}
              activeAgentIds={activeAgentIds}
              onStartNewSession={onStartNewSession}
              onBeforeNavigate={onBeforeNavigate}
              serverId={serverId}
              onBotAction={onBotAction}
            />
          ))
        : null}
      {expanded && bot.projects.length === 0 ? (
        <Text style={styles.emptyText}>
          {t("sidebar.view.bots.emptySessions", "No sessions yet")}
        </Text>
      ) : null}
    </View>
  );
}

function BotRow({
  bot,
  projects,
  expanded,
  onEdit,
  onStartNewSession,
  onBotAction,
}: {
  bot: BotSidebarTreeBotNode;
  projects: readonly SidebarProjectEntry[];
  expanded: boolean;
  onEdit: (bot: AgentProfile) => void;
  onStartNewSession: BotSidebarTreeProps["onStartNewSession"];
  onBotAction: BotSidebarTreeProps["onBotAction"];
}) {
  const revealsWithoutHover = useRevealsWithoutHover();
  const [isHovered, setIsHovered] = useState(false);
  const [starterOpen, setStarterOpen] = useState(false);
  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  const actionsVisible = isHovered || revealsWithoutHover || starterOpen;
  return (
    <View
      style={styles.outerRow}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <View style={styles.botRow}>
        <BotRowToggle
          bot={bot}
          expanded={expanded}
          onToggle={useBotTreeExpandStore.getState().toggleBot}
        />
        <BotActions
          bot={bot}
          projects={projects}
          starterOpen={starterOpen}
          actionsVisible={actionsVisible}
          onEdit={onEdit}
          onOpenChange={setStarterOpen}
          onStartNewSession={onStartNewSession}
          onBotAction={onBotAction}
        />
        <View style={styles.botStatus}>
          <StatusDot bucket={bot.statusBucket} />
        </View>
      </View>
    </View>
  );
}

function BotActions({
  bot,
  projects,
  starterOpen,
  actionsVisible,
  onEdit,
  onOpenChange,
  onStartNewSession,
  onBotAction,
}: {
  bot: BotSidebarTreeBotNode;
  projects: readonly SidebarProjectEntry[];
  starterOpen: boolean;
  actionsVisible: boolean;
  onEdit: (bot: AgentProfile) => void;
  onOpenChange: (open: boolean) => void;
  onStartNewSession: BotSidebarTreeProps["onStartNewSession"];
  onBotAction: BotSidebarTreeProps["onBotAction"];
}) {
  const { t } = useTranslation();
  const handleMemory = useCallback(
    () => onBotAction({ type: "memory", bot: bot.bot }),
    [bot.bot, onBotAction],
  );
  const handleTriggers = useCallback(
    () => onBotAction({ type: "triggers", bot: bot.bot }),
    [bot.bot, onBotAction],
  );
  return (
    <View style={[styles.actions, !actionsVisible ? styles.hiddenActions : styles.visibleActions]}>
      <BotStartAction
        botId={bot.id}
        projects={projects}
        open={starterOpen}
        onOpenChange={onOpenChange}
        onStartNewSession={onStartNewSession}
      />
      <BotConfigAction bot={bot} onEdit={onEdit} />
      <IconAction
        label={t("botEnhancements.memory.title")}
        icon={Brain}
        testID={`sidebar-bot-memory-${bot.id}`}
        onPress={handleMemory}
      />
      <IconAction
        label={t("botEnhancements.triggers.title")}
        icon={Settings2}
        testID={`sidebar-bot-triggers-${bot.id}`}
        onPress={handleTriggers}
      />
    </View>
  );
}

function BotRowToggle({ bot, expanded, onToggle }: BotRowToggleProps) {
  const handlePress = useCallback(() => onToggle(bot.id), [bot.id, onToggle]);
  return (
    <PressHighlight
      style={styles.botToggle}
      highlightStyle={styles.rowPressed}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityState={expanded ? EXPANDED_STATE : COLLAPSED_STATE}
      testID={`sidebar-bot-row-${bot.id}`}
    >
      <View style={styles.botLeading}>
        <SidebarInlineChevron collapsed={!expanded} testID={`sidebar-bot-chevron-${bot.id}`} />
        <AgentProfileGlyph
          icon={bot.bot.icon}
          color={bot.bot.color}
          provider={bot.bot.provider}
          serverId={null}
        />
      </View>
      <Text numberOfLines={1} style={styles.botName}>
        {bot.name}
      </Text>
      {bot.locked ? (
        <View style={styles.badge}>
          <ThemedLock size={12} uniProps={mutedMapping} />
        </View>
      ) : null}
    </PressHighlight>
  );
}

function BotStartAction({
  botId,
  projects,
  open,
  onOpenChange,
  onStartNewSession,
}: {
  botId: string;
  projects: readonly SidebarProjectEntry[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStartNewSession: BotSidebarTreeProps["onStartNewSession"];
}) {
  const { t } = useTranslation();
  const handleStartInBot = useCallback(
    () => onStartNewSession({ botId }),
    [botId, onStartNewSession],
  );
  const handleNoProject = useCallback(
    () => onStartNewSession({ botId, noProject: true }),
    [botId, onStartNewSession],
  );
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        style={styles.iconButton}
        accessibilityRole="button"
        accessibilityLabel={t("sidebar.view.bots.newSession", "New session")}
        testID={`sidebar-bot-start-${botId}`}
      >
        <DensityIcon icon={Plus} size="xs" color="foregroundMuted" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        side="bottom"
        width={240}
        sheetTitle={t("sidebar.view.bots.newSession", "New session")}
      >
        <DropdownMenuItem leading={plusMenuItemIcon} onSelect={handleStartInBot}>
          {t("sidebar.view.bots.startInBot", "Start in this Bot")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{t("sidebar.view.bots.projects", "Projects")}</DropdownMenuLabel>
        {projects.map((project) => (
          <BotProjectStartItem
            key={project.viewKey}
            botId={botId}
            project={project}
            onStartNewSession={onStartNewSession}
          />
        ))}
        <DropdownMenuItem leading={folderMenuItemIcon} onSelect={handleNoProject}>
          {t("sidebar.view.bots.noProjectGroup", "No project")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function BotProjectStartItem({
  botId,
  project,
  onStartNewSession,
}: {
  botId: string;
  project: SidebarProjectEntry;
  onStartNewSession: BotSidebarTreeProps["onStartNewSession"];
}) {
  const handleSelect = useCallback(() => {
    onStartNewSession({
      botId,
      projectId: project.hosts[0]?.projectId ?? project.viewKey,
    });
  }, [botId, onStartNewSession, project]);
  return (
    <DropdownMenuItem leading={folderMenuItemIcon} onSelect={handleSelect}>
      {project.projectName}
    </DropdownMenuItem>
  );
}

function BotConfigAction({
  bot,
  onEdit,
}: {
  bot: BotSidebarTreeBotNode;
  onEdit: (bot: AgentProfile) => void;
}) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => onEdit(bot.bot), [bot.bot, onEdit]);
  return (
    <IconAction
      label={
        bot.locked
          ? t("sidebar.view.bots.viewSpec", "View spec")
          : t("sidebar.view.bots.configureBot", "Configure Bot")
      }
      icon={bot.locked ? Eye : Settings2}
      testID={`sidebar-bot-config-${bot.id}`}
      onPress={handlePress}
    />
  );
}

function ProjectSection({
  bot,
  project,
  expanded,
  expandedAgentKeys,
  activeAgentIds,
  onStartNewSession,
  onBeforeNavigate,
  serverId,
  onBotAction,
}: {
  bot: BotSidebarTreeBotNode;
  project: BotSidebarTreeProjectNode;
  expanded: boolean;
  expandedAgentKeys: ReadonlySet<string>;
  activeAgentIds: ReadonlySet<string>;
  onStartNewSession: BotSidebarTreeProps["onStartNewSession"];
  onBeforeNavigate?: () => void;
  serverId: string | null;
  onBotAction: BotSidebarTreeProps["onBotAction"];
}) {
  return (
    <View style={styles.projectBlock}>
      <ProjectRow
        bot={bot}
        project={project}
        expanded={expanded}
        onStartNewSession={onStartNewSession}
        onBotAction={onBotAction}
      />
      {expanded
        ? project.agents.map((agent) => (
            <AgentSection
              key={agent.key}
              botId={bot.id}
              projectKey={project.key}
              agent={agent}
              active={activeAgentIds.has(agent.agentId)}
              expanded={expandedAgentKeys.has(agentExpandKey(bot.id, project.key, agent.key))}
              onBeforeNavigate={onBeforeNavigate}
              serverId={serverId}
              onBotAction={onBotAction}
            />
          ))
        : null}
    </View>
  );
}

function ProjectRow({
  bot,
  project,
  expanded,
  onStartNewSession,
  onBotAction,
}: {
  bot: BotSidebarTreeBotNode;
  project: BotSidebarTreeProjectNode;
  expanded: boolean;
  onStartNewSession: BotSidebarTreeProps["onStartNewSession"];
  onBotAction: BotSidebarTreeProps["onBotAction"];
}) {
  const revealsWithoutHover = useRevealsWithoutHover();
  const [isHovered, setIsHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  return (
    <View
      style={styles.outerRow}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <View style={styles.projectRow}>
        <ProjectRowToggle botId={bot.id} project={project} expanded={expanded} />
        <ProjectTrailing
          bot={bot}
          project={project}
          expanded={expanded}
          actionsVisible={isHovered || revealsWithoutHover}
          onStartNewSession={onStartNewSession}
          onBotAction={onBotAction}
        />
      </View>
    </View>
  );
}

function ProjectTrailing({
  bot,
  project,
  expanded,
  actionsVisible,
  onStartNewSession,
  onBotAction,
}: {
  bot: BotSidebarTreeBotNode;
  project: BotSidebarTreeProjectNode;
  expanded: boolean;
  actionsVisible: boolean;
  onStartNewSession: BotSidebarTreeProps["onStartNewSession"];
  onBotAction: BotSidebarTreeProps["onBotAction"];
}) {
  const { t } = useTranslation();
  const handleMemory = useCallback(() => {
    onBotAction({
      type: "memory",
      bot: bot.bot,
      ...(project.projectId ? { projectId: project.projectId, projectName: project.name } : {}),
    });
  }, [bot.bot, onBotAction, project.name, project.projectId]);
  return (
    <>
      <View style={[styles.projectAction, !actionsVisible && styles.hiddenActions]}>
        <ProjectStartAction
          botId={bot.id}
          project={project}
          onStartNewSession={onStartNewSession}
        />
        <IconAction
          label={t("botEnhancements.memory.title")}
          icon={Brain}
          testID={`sidebar-bot-project-memory-${bot.id}-${project.key}`}
          onPress={handleMemory}
        />
      </View>
      <View style={styles.projectTrailing}>
        <Text style={styles.count}>{project.sessionCount}</Text>
        <SidebarInlineChevron collapsed={!expanded} />
      </View>
    </>
  );
}

function ProjectRowToggle({ botId, project, expanded }: ProjectRowToggleProps) {
  const { t } = useTranslation();
  const handlePress = useCallback(
    () => useBotTreeExpandStore.getState().toggleProject(projectExpandKey(botId, project.key)),
    [botId, project.key],
  );
  return (
    <PressHighlight
      style={styles.projectToggle}
      highlightStyle={styles.rowPressed}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityState={expanded ? EXPANDED_STATE : COLLAPSED_STATE}
      testID={`sidebar-bot-project-row-${botId}-${project.key}`}
    >
      <ThemedFolder size={ICON_SIZE.sm} uniProps={mutedMapping} />
      <Text numberOfLines={1} style={styles.projectName}>
        {project.kind === "no-project"
          ? t("sidebar.view.bots.noProjectGroup", "No project")
          : project.name}
      </Text>
    </PressHighlight>
  );
}

function ProjectStartAction({
  botId,
  project,
  onStartNewSession,
}: {
  botId: string;
  project: BotSidebarTreeProjectNode;
  onStartNewSession: BotSidebarTreeProps["onStartNewSession"];
}) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => {
    onStartNewSession({
      botId,
      projectId: project.projectId ?? undefined,
      noProject: project.kind === "no-project" ? true : undefined,
    });
  }, [botId, onStartNewSession, project.kind, project.projectId]);
  return (
    <IconAction
      label={t("sidebar.view.bots.newProjectSession", "New session in project")}
      icon={Plus}
      testID={`sidebar-bot-project-start-${botId}-${project.key}`}
      onPress={handlePress}
    />
  );
}

function AgentSection({
  botId,
  projectKey,
  agent,
  active,
  expanded,
  onBeforeNavigate,
  serverId,
  onBotAction,
}: {
  botId: string;
  projectKey: string;
  agent: BotSidebarTreeAgentNode;
  active: boolean;
  expanded: boolean;
  onBeforeNavigate?: () => void;
  serverId: string | null;
  onBotAction: BotSidebarTreeProps["onBotAction"];
}) {
  const { t } = useTranslation();
  const toggleAgent = useBotTreeExpandStore((state) => state.toggleAgent);
  const handleToggle = useCallback(
    () => toggleAgent(agentExpandKey(botId, projectKey, agent.key)),
    [agent.key, botId, projectKey, toggleAgent],
  );
  const handleHandoff = useCallback(
    () =>
      onBotAction({
        type: "handoff",
        source: {
          serverId: agent.serverId,
          agentId: agent.agentId,
          workspaceId: agent.workspaceId,
        },
      }),
    [agent.agentId, agent.serverId, agent.workspaceId, onBotAction],
  );
  return (
    <View style={styles.agentBlock}>
      <View style={[styles.agentRow, active && styles.activeRow]}>
        <AgentRowToggle agent={agent} active={active} onBeforeNavigate={onBeforeNavigate} />
        <IconAction
          label={t("botEnhancements.handoff.action")}
          icon={Send}
          testID={`sidebar-bot-agent-handoff-${agent.agentId}`}
          onPress={handleHandoff}
        />
        {agent.subagents.length > 0 ? (
          <AgentDisclosureAction expanded={expanded} onToggle={handleToggle} />
        ) : null}
      </View>
      {expanded
        ? agent.subagents.map((subagent) => (
            <SubagentRow
              key={subagent.key}
              subagent={subagent}
              onBeforeNavigate={onBeforeNavigate}
              serverId={serverId}
            />
          ))
        : null}
    </View>
  );
}

function AgentRowToggle({ agent, active, onBeforeNavigate }: AgentRowToggleProps) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => {
    onBeforeNavigate?.();
    navigateToAgent({
      serverId: agent.serverId,
      agentId: agent.agentId,
      workspaceId: agent.workspaceId,
    });
  }, [agent, onBeforeNavigate]);
  return (
    <PressHighlight
      style={styles.agentToggle}
      highlightStyle={styles.rowPressed}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={agent.title ?? t("sidebar.view.bots.agent", "Agent")}
      accessibilityState={active ? ACTIVE_STATE : INACTIVE_STATE}
      aria-selected={active}
      testID={`sidebar-bot-agent-${agent.agentId}`}
    >
      <StatusDot bucket={agent.statusBucket} />
      <Text numberOfLines={1} style={styles.agentTitle}>
        {agent.title || t("sidebar.view.bots.agent", "Agent")}
      </Text>
    </PressHighlight>
  );
}

function AgentDisclosureAction({
  expanded,
  onToggle,
}: {
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  return (
    <PressHighlight
      style={styles.agentChevronButton}
      highlightStyle={styles.iconPressed}
      onPress={onToggle}
      accessibilityRole="button"
      accessibilityLabel={
        expanded
          ? t("sidebar.view.bots.collapseSubagents", "Collapse subagents")
          : t("sidebar.view.bots.expandSubagents", "Expand subagents")
      }
    >
      <DensityIcon icon={expanded ? ChevronDown : ChevronRight} size="xs" color="foregroundMuted" />
    </PressHighlight>
  );
}

function SubagentRow({
  subagent,
  onBeforeNavigate,
  serverId,
}: {
  subagent: BotSidebarTreeSubagentNode;
  onBeforeNavigate?: () => void;
  serverId: string | null;
}) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => {
    onBeforeNavigate?.();
    if (subagent.kind === "paseo") {
      navigateToAgent({
        serverId: subagent.serverId,
        agentId: subagent.id,
        workspaceId: subagent.workspaceId,
      });
      return;
    }
    navigateToWorkspace({
      serverId: subagent.serverId || serverId || "",
      workspaceId: subagent.workspaceId,
      target: {
        kind: "provider_subagent",
        parentAgentId: subagent.parentAgentId,
        subagentId: subagent.id,
      },
    });
  }, [onBeforeNavigate, serverId, subagent]);
  return (
    <PressHighlight
      style={styles.subagentRow}
      highlightStyle={styles.rowPressed}
      onPress={handlePress}
      accessibilityRole="button"
      testID={`sidebar-bot-subagent-${subagent.kind}-${subagent.id}`}
    >
      <StatusDot bucket={subagent.statusBucket} />
      <Text numberOfLines={1} style={styles.subagentTitle}>
        {subagent.title ||
          subagent.description ||
          subagent.subtitle ||
          t("sidebar.view.bots.subagent", "Subagent")}
      </Text>
    </PressHighlight>
  );
}

function StatusDot({ bucket }: { bucket: BotSidebarTreeBotNode["statusBucket"] }) {
  if (bucket === "idle") return <View style={styles.statusDotIdle} />;
  return <View style={[styles.statusDot, statusDotStyle(bucket)]} />;
}

function IconAction({
  label,
  icon,
  onPress,
  testID,
}: {
  label: string;
  icon: typeof Plus;
  onPress: () => void;
  testID: string;
}) {
  return (
    <PressHighlight
      style={styles.iconButton}
      highlightStyle={styles.iconPressed}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      testID={testID}
    >
      <DensityIcon icon={icon} size="xs" color="foregroundMuted" />
    </PressHighlight>
  );
}

function useAutoExpandActiveAgents(
  model: BotSidebarTreeModel,
  selection: ReturnType<typeof useActiveWorkspaceSelection>,
  focusedAgentId: string | null,
) {
  const expandAncestors = useBotTreeExpandStore((state) => state.expandAncestors);
  // Keyed by target, not by model: the model rebuilds on every session tick, and re-running the
  // expansion then would also re-open branches the user collapsed.
  const autoExpandedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selection || !focusedAgentId) return;
    const targetKey = `${selection.serverId}:${selection.workspaceId}:${focusedAgentId}`;
    if (autoExpandedKeyRef.current === targetKey) return;
    const ancestors: BotTreeAncestorKeys[] = [];
    for (const bot of model.bots) {
      for (const project of bot.projects) {
        const agent = project.agents.find(
          (candidate) =>
            candidate.agentId === focusedAgentId &&
            candidate.serverId === selection.serverId &&
            candidate.workspaceId === selection.workspaceId,
        );
        if (agent) {
          ancestors.push({ botId: bot.id, projectKey: project.key, agentKey: agent.key });
        }
      }
    }
    if (ancestors.length === 0) return;
    autoExpandedKeyRef.current = targetKey;
    expandAncestors(ancestors);
  }, [expandAncestors, focusedAgentId, model, selection]);
}

function useRefreshProviderSubagents(
  serverId: string | null,
  sessions: ReturnType<typeof useSessionStore.getState>["sessions"],
) {
  // Sessions is replaced on every stream tick, so track what was refreshed to keep the effect off
  // the message path. New root agents still get their first list.
  const refreshedRef = useRef<{ readonly serverId: string; readonly keys: ReadonlySet<string> }>({
    serverId: "",
    keys: new Set(),
  });
  useEffect(() => {
    if (!serverId) return;
    const session = sessions[serverId];
    const client = session?.client;
    if (!client || session.serverInfo?.features?.providerSubagents !== true) return;
    const sameServer = refreshedRef.current.serverId === serverId;
    const refreshed = sameServer ? refreshedRef.current.keys : EMPTY_ACTIVE_AGENT_IDS;
    const next = new Set(refreshed);
    for (const agent of session.agents.values()) {
      if (agent.archivedAt || agent.background || agent.parentAgentId !== null) continue;
      if (next.has(agent.id)) continue;
      next.add(agent.id);
      void refreshProviderSubagents(client, serverId, agent.id).catch(() => undefined);
    }
    if (next.size !== refreshed.size) refreshedRef.current = { serverId, keys: next };
  }, [serverId, sessions]);
}

function findAgentsInWorkspace(
  bots: readonly BotSidebarTreeBotNode[],
  serverId: string,
  workspaceId: string,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const bot of bots) {
    for (const project of bot.projects) {
      for (const agent of project.agents) {
        if (agent.serverId === serverId && agent.workspaceId === workspaceId)
          ids.add(agent.agentId);
      }
    }
  }
  return ids;
}

const ThemedFolder = withUnistyles(Folder);
const ThemedLock = withUnistyles(Lock);
const ThemedPlus = withUnistyles(Plus);
const mutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const plusMenuItemIcon = <ThemedPlus size={ICON_SIZE.sm} uniProps={mutedMapping} />;
const folderMenuItemIcon = <ThemedFolder size={ICON_SIZE.sm} uniProps={mutedMapping} />;
const EMPTY_ACTIVE_AGENT_IDS: ReadonlySet<string> = new Set();
const EXPANDED_STATE = { expanded: true } as const;
const COLLAPSED_STATE = { expanded: false } as const;
const ACTIVE_STATE = { selected: true } as const;
const INACTIVE_STATE = { selected: false } as const;

const styles = StyleSheet.create((theme) => ({
  root: { flex: 1 },
  header: {
    minHeight: 36,
    paddingHorizontal: theme.spacing[3],
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  title: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  headerActions: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  content: { paddingHorizontal: theme.spacing[2], paddingBottom: theme.spacing[6] },
  botBlock: { marginBottom: theme.spacing[2] },
  outerRow: { position: "relative" },
  botRow: {
    minHeight: 40,
    borderRadius: theme.borderRadius.lg,
    flexDirection: "row",
    alignItems: "center",
  },
  rowContent: { minWidth: 0, flex: 1, alignItems: "center" },
  botToggle: {
    flex: 1,
    minWidth: 0,
    minHeight: 40,
    paddingLeft: theme.spacing[2],
    paddingRight: theme.spacing[1],
    borderRadius: theme.borderRadius.lg,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  botLeading: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  botName: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    flex: 1,
    minWidth: 0,
  },
  badge: { alignItems: "center", justifyContent: "center" },
  emptyText: {
    marginLeft: theme.spacing[6],
    paddingVertical: theme.spacing[2],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    marginRight: theme.spacing[1],
    gap: theme.spacing[0.5],
  },
  hiddenActions: { opacity: 0, pointerEvents: "none" },
  visibleActions: { opacity: 1 },
  iconButton: {
    width: 28,
    height: 28,
    borderRadius: theme.borderRadius.base,
    alignItems: "center",
    justifyContent: "center",
  },
  iconPressed: { backgroundColor: theme.colors.surface2 },
  projectBlock: { marginLeft: theme.spacing[3] },
  projectRow: {
    minHeight: 34,
    borderRadius: theme.borderRadius.base,
    flexDirection: "row",
    alignItems: "center",
  },
  projectContent: { flex: 1, minWidth: 0, alignItems: "center" },
  projectToggle: {
    flex: 1,
    minWidth: 0,
    minHeight: 34,
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[1],
    borderRadius: theme.borderRadius.base,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  projectName: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    flex: 1,
    minWidth: 0,
  },
  projectTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    marginRight: theme.spacing[1],
  },
  count: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
  projectAction: { marginRight: theme.spacing[1] },
  agentBlock: { marginLeft: theme.spacing[4] },
  agentRow: {
    minHeight: 34,
    borderRadius: theme.borderRadius.base,
    flexDirection: "row",
    alignItems: "center",
  },
  agentContent: { flex: 1, minWidth: 0, alignItems: "center" },
  activeRow: { backgroundColor: theme.colors.surfaceSidebarSelected },
  agentToggle: {
    flex: 1,
    minWidth: 0,
    minHeight: 34,
    paddingLeft: theme.spacing[2],
    paddingRight: theme.spacing[1],
    borderRadius: theme.borderRadius.base,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  agentTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    flex: 1,
    minWidth: 0,
  },
  agentChevronButton: {
    width: 24,
    height: 24,
    marginRight: theme.spacing[1],
    borderRadius: theme.borderRadius.base,
    alignItems: "center",
    justifyContent: "center",
  },
  subagentRow: {
    minHeight: 30,
    marginLeft: theme.spacing[4],
    paddingLeft: theme.spacing[2],
    paddingRight: theme.spacing[2],
    borderRadius: theme.borderRadius.base,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  subagentTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    flex: 1,
    minWidth: 0,
  },
  botStatus: { marginRight: theme.spacing[1] },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
    flexShrink: 0,
  },
  statusDotIdle: {
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foregroundExtraMuted,
    opacity: 0.45,
    flexShrink: 0,
  },
  statusRunning: { backgroundColor: theme.colors.statusDotRunning },
  statusNeedsInput: { backgroundColor: theme.colors.statusDotWarning },
  statusFailed: { backgroundColor: theme.colors.statusDotDanger },
  statusAttention: { backgroundColor: theme.colors.statusDotSuccess },
  statusWaiting: { backgroundColor: theme.colors.statusDotRunning, opacity: 0.5 },
  rowPressed: { backgroundColor: theme.colors.surfaceSidebarHover },
}));

function statusDotStyle(bucket: Exclude<BotSidebarTreeBotNode["statusBucket"], "idle">) {
  switch (bucket) {
    case "running":
      return styles.statusRunning;
    case "needs_input":
      return styles.statusNeedsInput;
    case "failed":
      return styles.statusFailed;
    case "attention":
      return styles.statusAttention;
    case "waiting":
      return styles.statusWaiting;
  }
}
