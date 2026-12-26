import { useMemo, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import GitBranch from "lucide-react-native/icons/git-branch";
import { withUnistyles } from "react-native-unistyles";
import { DropdownMenuSubTrigger, type MenuPageDefinition } from "@/components/ui/dropdown-menu";
import { GitActionMenuItem, GitActionsSplitButton } from "@/git/actions-split-button";
import { GIT_ACTION_ICONS } from "@/git/action-icons";
import { actionsWithoutPrimary } from "@/git/policy";
import { useGitActionRunner, useGitActions } from "@/git/use-actions";
import { useShortcutKeys } from "@/keyboard";
import type { Theme } from "@/styles/theme";

const ThemedGitBranch = withUnistyles(GitBranch);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const GIT_MENU_ICON = <ThemedGitBranch size={16} uniProps={mutedIconMapping} />;
const GIT_MENU_PAGE_ID = "workspace-git-actions";

interface WorkspaceActionsProps {
  serverId: string;
  workspaceId: string;
  cwd: string;
}

export function WorkspaceActions({ serverId, workspaceId, cwd }: WorkspaceActionsProps) {
  const { gitActions } = useGitActions({
    serverId,
    workspaceId,
    cwd,
    icons: GIT_ACTION_ICONS,
  });

  return <GitActionsSplitButton gitActions={gitActions} />;
}

export interface WorkspaceGitMenuPage {
  trigger: ReactElement | null;
  pages: MenuPageDefinition[];
}

/**
 * Workspace Git actions as a submenu page of the workspace `⋯` menu when narrow wide-touch
 * top rows fold labelled accessories.
 */
export function useWorkspaceGitMenuPage({
  serverId,
  workspaceId,
  cwd,
}: {
  serverId: string;
  workspaceId: string;
  cwd: string | null;
}): WorkspaceGitMenuPage {
  const { t } = useTranslation();
  const runGitAction = useGitActionRunner();
  const archiveShortcutKeys = useShortcutKeys("paseo/workspace.archive");
  const { gitActions } = useGitActions({
    serverId,
    workspaceId,
    cwd: cwd ?? "",
    icons: GIT_ACTION_ICONS,
  });

  return useMemo(() => {
    if (!cwd) {
      return { trigger: null, pages: [] };
    }
    const items = [
      ...(gitActions.primary ? [gitActions.primary] : []),
      ...actionsWithoutPrimary(gitActions),
    ];
    if (items.length === 0) {
      return { trigger: null, pages: [] };
    }
    const label = gitActions.primary?.label ?? t("workspace.git.actions.moreActions");
    return {
      trigger: (
        <DropdownMenuSubTrigger
          id={GIT_MENU_PAGE_ID}
          testID="workspace-header-collapsed-git"
          leading={GIT_MENU_ICON}
        >
          {label}
        </DropdownMenuSubTrigger>
      ),
      pages: [
        {
          id: GIT_MENU_PAGE_ID,
          title: label,
          scrollable: true,
          content: items.map((action, index) => (
            <GitActionMenuItem
              key={action.id}
              action={action}
              onSelect={runGitAction}
              archiveShortcutKeys={archiveShortcutKeys}
              needsSeparator={action.startsGroup}
              showSeparator={index > 0}
              closeOnSelect={
                action.status === "idle" &&
                action.id === "pr" &&
                action.label === action.pendingLabel &&
                action.label === action.successLabel
              }
            />
          )),
        },
      ],
    };
  }, [archiveShortcutKeys, cwd, gitActions, runGitAction, t]);
}
