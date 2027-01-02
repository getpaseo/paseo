import { withUnistyles } from "react-native-unistyles";
import Archive from "lucide-react-native/icons/archive";
import ArrowDownUp from "lucide-react-native/icons/arrow-down-up";
import CloudDownload from "lucide-react-native/icons/cloud-download";
import CloudUpload from "lucide-react-native/icons/cloud-upload";
import Download from "lucide-react-native/icons/download";
import GitCommitHorizontal from "lucide-react-native/icons/git-commit-horizontal";
import GitMerge from "lucide-react-native/icons/git-merge";
import RefreshCcw from "lucide-react-native/icons/refresh-ccw";
import Upload from "lucide-react-native/icons/upload";
import type { Theme } from "@/styles/theme";

const ThemedGitCommitHorizontal = withUnistyles(GitCommitHorizontal);
const ThemedDownload = withUnistyles(Download);
const ThemedCloudDownload = withUnistyles(CloudDownload);
const ThemedCloudUpload = withUnistyles(CloudUpload);
const ThemedUpload = withUnistyles(Upload);
const ThemedArrowDownUp = withUnistyles(ArrowDownUp);
const ThemedGitMerge = withUnistyles(GitMerge);
const ThemedRefreshCcw = withUnistyles(RefreshCcw);
const ThemedArchive = withUnistyles(Archive);

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export const GIT_ACTION_ICONS = {
  commit: <ThemedGitCommitHorizontal size={16} uniProps={mutedColorMapping} />,
  fetch: <ThemedCloudDownload size={16} uniProps={mutedColorMapping} />,
  pull: <ThemedDownload size={16} uniProps={mutedColorMapping} />,
  push: <ThemedUpload size={16} uniProps={mutedColorMapping} />,
  publish: <ThemedCloudUpload size={16} uniProps={mutedColorMapping} />,
  sync: <ThemedArrowDownUp size={16} uniProps={mutedColorMapping} />,
  merge: <ThemedGitMerge size={16} uniProps={mutedColorMapping} />,
  mergeFromBase: <ThemedRefreshCcw size={16} uniProps={mutedColorMapping} />,
  archive: <ThemedArchive size={16} uniProps={mutedColorMapping} />,
};
