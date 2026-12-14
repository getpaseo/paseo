import type { ReactElement } from "react";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Folder from "lucide-react-native/icons/folder";
import FolderGit2 from "lucide-react-native/icons/folder-git-2";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import GitBranch from "lucide-react-native/icons/git-branch";
import GitPullRequest from "lucide-react-native/icons/git-pull-request";
import { NoProjectFolderIcon } from "@/components/icons/no-project-folder-icon";
import { ProjectIconView } from "@/components/project-icon-view";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { projectIconPlaceholderLabelFromDisplayName } from "@/utils/project-display-name";

const ThemedFolder = withUnistyles(Folder);
const ThemedFolderPlus = withUnistyles(FolderPlus);
const ThemedFolderGit = withUnistyles(FolderGit2);
const ThemedGitBranch = withUnistyles(GitBranch);
const ThemedGitPullRequest = withUnistyles(GitPullRequest);
const ThemedNoProjectFolder = withUnistyles(NoProjectFolderIcon);
const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export const folderIcon = <ThemedFolder size={ICON_SIZE.sm} uniProps={mutedColor} />;
export const existingWorktreeIcon = <ThemedFolderGit size={ICON_SIZE.sm} uniProps={mutedColor} />;
export const addProjectIcon = <ThemedFolderPlus size={ICON_SIZE.sm} uniProps={mutedColor} />;
export const branchIcon = <ThemedGitBranch size={ICON_SIZE.sm} uniProps={mutedColor} />;
export const pullRequestIcon = <ThemedGitPullRequest size={ICON_SIZE.sm} uniProps={mutedColor} />;
// The size of a project's icon, so No project fills the slot a project would.
export const noProjectIcon = <ThemedNoProjectFolder size={ICON_SIZE.md} uniProps={mutedColor} />;

// Single uppercase initial inside an iconSize.md (16px) square — below the smallest font-size
// token, so it stays a literal sized to the box.
const PROJECT_ICON_FALLBACK_FONT_SIZE = 10;

export function ProjectIcon({
  projectViewKey,
  projectName,
  iconDataUri,
}: {
  projectViewKey: string;
  projectName: string;
  iconDataUri: string | null;
}): ReactElement {
  const placeholderLabel = projectIconPlaceholderLabelFromDisplayName(projectName);
  return (
    <ProjectIconView
      iconDataUri={iconDataUri}
      initial={placeholderLabel.charAt(0).toUpperCase() || "?"}
      projectViewKey={projectViewKey}
      size={ICON_SIZE.md}
      textStyle={styles.fallbackText}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  fallbackText: {
    fontSize: PROJECT_ICON_FALLBACK_FONT_SIZE,
    fontWeight: theme.fontWeight.semibold,
  },
}));
