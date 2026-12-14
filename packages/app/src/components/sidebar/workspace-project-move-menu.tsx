import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import Folder from "lucide-react-native/icons/folder";
import FolderGit2 from "lucide-react-native/icons/folder-git-2";
import FolderMinus from "lucide-react-native/icons/folder-minus";
import { MenuItem, MenuSeparator, type MenuPageDefinition } from "@/components/ui/menu";
import type { SidebarProjectEntry } from "@/hooks/use-sidebar-workspaces-list";
import type { MoveSidebarWorkspaceToProject } from "@/hooks/use-sidebar-workspace-project-move";
import type { Theme } from "@/styles/theme";
import { NO_PROJECT_GROUP_KEY } from "./sidebar-projection";
import {
  resolveWorkspaceMoveTargets,
  type MovableSidebarWorkspace,
  type WorkspaceProjectMoveTarget,
} from "./workspace-project-move";

export const WORKSPACE_MOVE_PROJECT_PAGE_ID = "workspaceMoveProject";

interface SidebarWorkspaceProjectMoveContextValue {
  projects: readonly SidebarProjectEntry[];
  supportsMoveByServerId: ReadonlyMap<string, boolean>;
  supportsProjectlessByServerId: ReadonlyMap<string, boolean>;
  onMoveWorkspaceToProject: MoveSidebarWorkspaceToProject | null;
}

const EMPTY_MOVE_CONTEXT: SidebarWorkspaceProjectMoveContextValue = {
  projects: [],
  supportsMoveByServerId: new Map(),
  supportsProjectlessByServerId: new Map(),
  onMoveWorkspaceToProject: null,
};

const SidebarWorkspaceProjectMoveContext =
  createContext<SidebarWorkspaceProjectMoveContextValue>(EMPTY_MOVE_CONTEXT);

export function SidebarWorkspaceProjectMoveProvider({
  projects,
  supportsMoveByServerId,
  supportsProjectlessByServerId,
  onMoveWorkspaceToProject,
  children,
}: {
  projects: readonly SidebarProjectEntry[];
  supportsMoveByServerId: ReadonlyMap<string, boolean>;
  supportsProjectlessByServerId: ReadonlyMap<string, boolean>;
  onMoveWorkspaceToProject: MoveSidebarWorkspaceToProject;
  children: ReactNode;
}) {
  const value = useMemo<SidebarWorkspaceProjectMoveContextValue>(
    () => ({
      projects,
      supportsMoveByServerId,
      supportsProjectlessByServerId,
      onMoveWorkspaceToProject,
    }),
    [onMoveWorkspaceToProject, projects, supportsMoveByServerId, supportsProjectlessByServerId],
  );
  return (
    <SidebarWorkspaceProjectMoveContext.Provider value={value}>
      {children}
    </SidebarWorkspaceProjectMoveContext.Provider>
  );
}

const MENU_ICON_SIZE = 14;
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const ThemedFolder = withUnistyles(Folder);
const ThemedFolderGit2 = withUnistyles(FolderGit2);
const ThemedFolderMinus = withUnistyles(FolderMinus);

const folderLeading = <ThemedFolder size={MENU_ICON_SIZE} uniProps={mutedIconMapping} />;
const gitFolderLeading = <ThemedFolderGit2 size={MENU_ICON_SIZE} uniProps={mutedIconMapping} />;
const noProjectLeading = <ThemedFolderMinus size={MENU_ICON_SIZE} uniProps={mutedIconMapping} />;

const NO_PAGES: readonly MenuPageDefinition[] = [];

function leadingIconForTarget(target: WorkspaceProjectMoveTarget): ReactElement {
  if (target.projectId === null) {
    return noProjectLeading;
  }
  return target.projectKind === "git" ? gitFolderLeading : folderLeading;
}

function WorkspaceMoveProjectTargetItem({
  workspaceKey,
  target,
  label,
  onSelectTarget,
}: {
  workspaceKey: string;
  target: WorkspaceProjectMoveTarget;
  label: string;
  onSelectTarget: (target: WorkspaceProjectMoveTarget) => void;
}): ReactElement {
  const handleSelect = useCallback(() => {
    onSelectTarget(target);
  }, [onSelectTarget, target]);

  return (
    <MenuItem
      leading={leadingIconForTarget(target)}
      onSelect={handleSelect}
      testID={`sidebar-workspace-move-target-${workspaceKey}-${target.key}`}
    >
      {label}
    </MenuItem>
  );
}

function WorkspaceMoveProjectPage({
  workspaceKey,
  targets,
  onSelectTarget,
}: {
  workspaceKey: string;
  targets: readonly WorkspaceProjectMoveTarget[];
  onSelectTarget: (target: WorkspaceProjectMoveTarget) => void;
}): ReactElement {
  const { t } = useTranslation();
  const projectTargets = targets.filter((target) => target.key !== NO_PROJECT_GROUP_KEY);
  const noProjectTarget = targets.find((target) => target.key === NO_PROJECT_GROUP_KEY) ?? null;

  return (
    <>
      {projectTargets.map((target) => (
        <WorkspaceMoveProjectTargetItem
          key={target.key}
          workspaceKey={workspaceKey}
          target={target}
          label={target.projectName ?? target.key}
          onSelectTarget={onSelectTarget}
        />
      ))}
      {projectTargets.length > 0 && noProjectTarget ? <MenuSeparator /> : null}
      {noProjectTarget ? (
        <WorkspaceMoveProjectTargetItem
          key={noProjectTarget.key}
          workspaceKey={workspaceKey}
          target={noProjectTarget}
          label={t("sidebar.noProject.title")}
          onSelectTarget={onSelectTarget}
        />
      ) : null}
    </>
  );
}

/**
 * Resolves the "Move to project" submenu pages for a workspace from the nearest
 * `SidebarWorkspaceProjectMoveProvider`. Safe to call outside the provider (returns no pages).
 */
export function useWorkspaceMoveProjectMenu(workspace: MovableSidebarWorkspace | null): {
  hasTargets: boolean;
  pages: readonly MenuPageDefinition[];
} {
  const {
    projects,
    supportsMoveByServerId,
    supportsProjectlessByServerId,
    onMoveWorkspaceToProject,
  } = useContext(SidebarWorkspaceProjectMoveContext);

  const targets = useMemo(() => {
    if (!workspace || !onMoveWorkspaceToProject) {
      return [];
    }
    return resolveWorkspaceMoveTargets({
      workspace,
      projects,
      supportsMove: supportsMoveByServerId.get(workspace.serverId) === true,
      supportsProjectless: supportsProjectlessByServerId.get(workspace.serverId) === true,
    });
  }, [
    onMoveWorkspaceToProject,
    projects,
    supportsMoveByServerId,
    supportsProjectlessByServerId,
    workspace,
  ]);

  const handleSelectTarget = useCallback(
    (target: WorkspaceProjectMoveTarget) => {
      if (!workspace || !onMoveWorkspaceToProject) return;
      onMoveWorkspaceToProject(workspace, target);
    },
    [onMoveWorkspaceToProject, workspace],
  );

  const pages = useWorkspaceMoveProjectMenuPages({
    workspaceKey: workspace?.workspaceKey ?? "",
    targets,
    onSelectTarget: workspace && onMoveWorkspaceToProject ? handleSelectTarget : undefined,
  });

  return {
    hasTargets: targets.length > 0 && onMoveWorkspaceToProject !== null,
    pages,
  };
}

/**
 * Menu page listing every same-host project (plus No project when supported) that a workspace can
 * move into. Shared by the row kebab dropdown and right-click context menu.
 */
export function useWorkspaceMoveProjectMenuPages(input: {
  workspaceKey: string;
  targets?: readonly WorkspaceProjectMoveTarget[];
  onSelectTarget?: (target: WorkspaceProjectMoveTarget) => void;
}): readonly MenuPageDefinition[] {
  const { t } = useTranslation();
  const { workspaceKey, targets, onSelectTarget } = input;
  return useMemo(() => {
    if (!targets || targets.length === 0 || !onSelectTarget) {
      return NO_PAGES;
    }
    return [
      {
        id: WORKSPACE_MOVE_PROJECT_PAGE_ID,
        title: t("sidebar.workspace.actions.moveToProject"),
        content: (
          <WorkspaceMoveProjectPage
            workspaceKey={workspaceKey}
            targets={targets}
            onSelectTarget={onSelectTarget}
          />
        ),
      },
    ];
  }, [onSelectTarget, t, targets, workspaceKey]);
}
