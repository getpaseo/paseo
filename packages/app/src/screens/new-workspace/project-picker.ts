import { useCallback, useEffect, useMemo, useState } from "react";
import type { ComboboxOption as ComboboxOptionType } from "@/components/ui/combobox";
import { isWorkspaceArchivePending } from "@/contexts/session-workspace-upserts";
import {
  filterWorkspaceProjectsForHost,
  getHostProjectSourceDirectory,
  resolveInitialWorkspaceProject,
  type HostProjectListItem,
} from "@/projects/host-projects";
import {
  createManualProjectSelectionContextKey,
  createProjectSelectionContextKey,
  createProjectSelection,
  reconcileProjectSelection,
  resolveInitialProjectSelectionSource,
  resolveProjectSelection,
  type ProjectSelection,
  type ProjectSelectionContext,
} from "./project-selection";

const PROJECT_OPTION_PREFIX = "project:";
export const NO_PROJECT_OPTION_ID = "no-project";

/** What the new workspace is created in. */
export type NewWorkspaceProjectChoice =
  | { kind: "project"; project: HostProjectListItem }
  | { kind: "no-project" }
  /** Nothing to create in yet: the host has no project it can use. */
  | { kind: "unset" };

interface NoProjectInput {
  /** The selected host can create a workspace with no project. */
  supported: boolean;
  /** The route asked to start with no project. */
  requested: boolean;
  /** The selected host's projects have loaded, so an empty list means it has none. */
  projectsLoaded: boolean;
  label: string;
}

interface NewWorkspaceProjectPickerInput {
  selectedServerId: string;
  projects: HostProjectListItem[];
  routeProject: HostProjectListItem | null;
  routeProjectContextViewKey: string | null;
  lastActiveProject: HostProjectListItem | null;
  allowAllProjects: boolean;
  restoredProjectId?: string | null;
  noProject: NoProjectInput;
}

interface NewWorkspaceProjectPickerState {
  choice: NewWorkspaceProjectChoice;
  /** The chosen project, or null when the choice is not a project. */
  selectedProject: HostProjectListItem | null;
  selectedSourceDirectory: string | null;
  projectPickerOptions: ComboboxOptionType[];
  projectByOptionId: Map<string, HostProjectListItem>;
  selectedProjectOptionId: string;
  handleSelectProjectOption: (id: string) => void;
}

function projectOptionId(projectId: string): string {
  return `${PROJECT_OPTION_PREFIX}${projectId}`;
}

function computeProjectOptionData(
  projects: readonly HostProjectListItem[],
  noProjectOption: ComboboxOptionType | null,
) {
  const projectByOptionId = new Map<string, HostProjectListItem>();
  const projectOptions = projects.map((project) => {
    const id = projectOptionId(project.viewKey);
    projectByOptionId.set(id, project);
    return { id, label: project.projectName };
  });
  const options = noProjectOption ? [noProjectOption, ...projectOptions] : projectOptions;
  return { options, projectByOptionId };
}

/**
 * Before the user picks, a workspace starts with no project when the route asks for it or the host
 * has no project to offer. Otherwise the project default stands.
 */
function startsWithNoProject(input: {
  noProject: NoProjectInput;
  selectableProjectCount: number;
}): boolean {
  const { noProject } = input;
  if (noProject.requested) return true;
  return noProject.projectsLoaded && input.selectableProjectCount === 0;
}

function resolveWorkspaceIdFromProjectWorkspaceKey(input: {
  selectedServerId: string;
  workspaceKey: string;
}): string | null {
  const prefix = `${input.selectedServerId}:`;
  return input.workspaceKey.startsWith(prefix) ? input.workspaceKey.slice(prefix.length) : null;
}

function hasPendingArchiveForProject(input: {
  selectedServerId: string;
  project: HostProjectListItem;
}): boolean {
  for (const workspaceKey of input.project.workspaceKeys) {
    const workspaceId = resolveWorkspaceIdFromProjectWorkspaceKey({
      selectedServerId: input.selectedServerId,
      workspaceKey,
    });
    if (
      workspaceId &&
      isWorkspaceArchivePending({ serverId: input.selectedServerId, workspaceId })
    ) {
      return true;
    }
  }

  return false;
}

export function useNewWorkspaceProjectPicker({
  selectedServerId,
  projects,
  routeProject,
  routeProjectContextViewKey,
  lastActiveProject,
  allowAllProjects,
  restoredProjectId,
  noProject,
}: NewWorkspaceProjectPickerInput): NewWorkspaceProjectPickerState {
  const selectableProjects = useMemo(
    () =>
      filterWorkspaceProjectsForHost({ projects, serverId: selectedServerId, allowAllProjects }),
    [allowAllProjects, projects, selectedServerId],
  );
  const initialProject = useMemo(
    () =>
      resolveInitialWorkspaceProject({
        routeProject,
        lastActiveProject,
        projects: selectableProjects,
        serverId: selectedServerId,
        allowAllProjects,
      }),
    [allowAllProjects, lastActiveProject, routeProject, selectableProjects, selectedServerId],
  );

  const selectionContextKey = createProjectSelectionContextKey({
    selectedServerId,
    routeProjectViewKey: routeProjectContextViewKey,
    allowAllProjects,
  });
  const manualSelectionContextKey = createManualProjectSelectionContextKey({
    routeProjectViewKey: routeProjectContextViewKey,
  });
  const shouldPreserveMissingProject = useCallback(
    (project: HostProjectListItem) =>
      hasPendingArchiveForProject({
        selectedServerId,
        project,
      }),
    [selectedServerId],
  );
  const selectionContext = useMemo<ProjectSelectionContext>(
    () => ({
      contextKey: selectionContextKey,
      manualContextKey: manualSelectionContextKey,
      selectedServerId,
      restoredProjectId,
      initialProject,
      initialProjectSource: resolveInitialProjectSelectionSource({
        initialProject,
        routeProject,
        lastActiveProject,
      }),
      projects: selectableProjects,
      routeProject,
      lastActiveProject,
      shouldPreserveMissingProject,
    }),
    [
      initialProject,
      restoredProjectId,
      lastActiveProject,
      manualSelectionContextKey,
      routeProject,
      selectableProjects,
      selectedServerId,
      selectionContextKey,
      shouldPreserveMissingProject,
    ],
  );
  const [projectSelection, setProjectSelection] = useState<ProjectSelection>(() =>
    createProjectSelection(selectionContext),
  );
  // Picking No project is remembered on its own, so a host that cannot use it shows its default
  // project and a host that can shows No project again.
  const [pickedNoProject, setPickedNoProject] = useState(restoredProjectId === null);

  useEffect(() => {
    setProjectSelection((current) => reconcileProjectSelection(current, selectionContext));
  }, [selectionContext]);

  const activeSelection = reconcileProjectSelection(projectSelection, selectionContext);
  const resolvedProject = resolveProjectSelection(activeSelection, selectionContext);
  const isNoProject =
    noProject.supported &&
    (pickedNoProject ||
      (activeSelection.source !== "manual" &&
        startsWithNoProject({ noProject, selectableProjectCount: selectableProjects.length })));
  const choice = useMemo<NewWorkspaceProjectChoice>(() => {
    if (isNoProject) return { kind: "no-project" };
    if (resolvedProject) return { kind: "project", project: resolvedProject };
    return { kind: "unset" };
  }, [isNoProject, resolvedProject]);
  const selectedProject = choice.kind === "project" ? choice.project : null;

  const noProjectOption = useMemo<ComboboxOptionType | null>(
    () =>
      noProject.supported
        ? { id: NO_PROJECT_OPTION_ID, label: noProject.label, pinned: true }
        : null,
    [noProject.label, noProject.supported],
  );
  const { options: projectPickerOptions, projectByOptionId } = useMemo(
    () => computeProjectOptionData(selectableProjects, noProjectOption),
    [noProjectOption, selectableProjects],
  );
  const handleSelectProjectOption = useCallback(
    (id: string) => {
      if (id === NO_PROJECT_OPTION_ID) {
        if (!noProject.supported) return;
        setPickedNoProject(true);
        // A host without No project falls back to its default, not to an earlier pick.
        setProjectSelection(createProjectSelection(selectionContext));
        return;
      }
      const project = projectByOptionId.get(id);
      if (!project) return;
      if (
        !allowAllProjects &&
        !project.hosts.some((host) => host.worktreeSupport !== "unsupported")
      )
        return;
      setPickedNoProject(false);
      setProjectSelection({
        contextKey: manualSelectionContextKey,
        project,
        originProject: project,
        source: "manual",
      });
    },
    [
      allowAllProjects,
      manualSelectionContextKey,
      noProject.supported,
      projectByOptionId,
      selectionContext,
    ],
  );

  return {
    choice,
    selectedProject,
    selectedSourceDirectory: selectedProject
      ? getHostProjectSourceDirectory(selectedProject, selectedServerId)
      : null,
    projectPickerOptions,
    projectByOptionId,
    selectedProjectOptionId: selectedOptionIdFor(choice),
    handleSelectProjectOption,
  };
}

function selectedOptionIdFor(choice: NewWorkspaceProjectChoice): string {
  if (choice.kind === "no-project") return NO_PROJECT_OPTION_ID;
  if (choice.kind === "project") return projectOptionId(choice.project.viewKey);
  return "";
}
