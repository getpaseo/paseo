import { useRouter } from "expo-router";
import { useEffect, useMemo } from "react";
import { useSidebarCallouts } from "@/contexts/sidebar-callout-context";
import { useHostQuery } from "@/data/host-query";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useDeferredActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import {
  buildWorktreeSetupCalloutPolicy,
  selectActiveGitWorkspaceProject,
  shouldShowWorktreeSetupCallout,
} from "./worktree-setup-callout-policy";

export function WorktreeSetupCalloutSource() {
  const selection = useDeferredActiveWorkspaceSelection();
  const selectedWorkspaceProject = useWorkspaceFields(
    selection?.serverId ?? null,
    selection?.workspaceId ?? null,
    (workspace) => selectActiveGitWorkspaceProject(selection?.serverId ?? "", workspace),
  );
  const activeProject = selectedWorkspaceProject;
  const callouts = useSidebarCallouts();
  const router = useRouter();
  const openProjectSettings = useStableEvent(() => {
    if (!activeProject) {
      return;
    }
    router.navigate(buildWorktreeSetupCalloutPolicy(activeProject).projectSettingsRoute);
  });

  const readQuery = useHostQuery({
    serverId: activeProject?.serverId,
    queryKey: ["project-config", activeProject?.serverId ?? "", activeProject?.repoRoot ?? ""],
    read: (hostClient) => {
      if (!activeProject) {
        throw new Error("Project config query requires an active git workspace");
      }
      return hostClient.readProjectConfig(activeProject.repoRoot);
    },
    enabled: Boolean(activeProject),
    dataShape: "value",
    staleTimeMs: "untilInvalidated",
    refetchOnMount: false,
    retry: false,
  });

  const calloutPolicy = useMemo(
    () =>
      activeProject && shouldShowWorktreeSetupCallout(readQuery.data)
        ? buildWorktreeSetupCalloutPolicy(activeProject)
        : null,
    [activeProject, readQuery.data],
  );

  useEffect(() => {
    if (!calloutPolicy) {
      return;
    }

    return callouts.show({
      id: calloutPolicy.id,
      dismissalKey: calloutPolicy.dismissalKey,
      priority: calloutPolicy.priority,
      title: calloutPolicy.title,
      description: calloutPolicy.description,
      actions: [
        { label: calloutPolicy.actionLabel, onPress: openProjectSettings, variant: "primary" },
      ],
      testID: calloutPolicy.testID,
    });
  }, [calloutPolicy, callouts, openProjectSettings]);

  return null;
}
