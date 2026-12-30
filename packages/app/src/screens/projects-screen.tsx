import Eye from "lucide-react-native/icons/eye";
import EyeOff from "lucide-react-native/icons/eye-off";
import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { ProjectIconView } from "@/components/project-icon-view";
import { SettingsCard, SettingsIconButton, SettingsItemRow } from "@/components/settings";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useProjects, type ProjectHostError } from "@/hooks/use-projects";
import { useProjectIcons } from "@/projects/icons";
import { createProjectIconTarget } from "@/projects/icon-target";
import { useProjectVisibility } from "@/projects/use-project-visibility";
import type { ProjectHostEntry, ProjectSummary } from "@/utils/projects";

interface ProjectsScreenProps {
  serverId: string;
  /** The project whose page is open beside this list, or null. */
  selectedProjectId: string | null;
  onOpenProject: (projectId: string) => void;
}

interface HostProject {
  project: ProjectSummary;
  host: ProjectHostEntry;
}

export default function ProjectsScreen({
  serverId,
  selectedProjectId,
  onOpenProject,
}: ProjectsScreenProps) {
  const { t } = useTranslation();
  const { projects, hostErrors, isLoading } = useProjects();
  const hostProjects = useMemo<HostProject[]>(
    () =>
      projects.flatMap((project) =>
        project.hosts
          .filter((host) => host.serverId === serverId)
          .map((host) => ({ project, host })),
      ),
    [projects, serverId],
  );
  const scopedErrors = hostErrors.filter((error) => error.serverId === serverId);
  const iconTargets = useMemo(
    () =>
      hostProjects.flatMap(({ project, host }) => {
        const target = createProjectIconTarget({
          projectViewKey: project.viewKey,
          placement: { ...host, iconWorkingDir: host.repoRoot },
        });
        return target ? [target] : [];
      }),
    [hostProjects],
  );
  const iconDataByProjectViewKey = useProjectIcons({
    projects: iconTargets,
  });

  if (isLoading && hostProjects.length === 0) {
    return (
      <View style={styles.centered} testID="projects-list">
        <LoadingSpinner size="large" color={styles.spinnerColor.color} />
      </View>
    );
  }

  if (hostProjects.length === 0) {
    return (
      <View style={styles.centered} testID="projects-list">
        <Text style={styles.emptyText}>{t("sidebar.project.empty.title")}</Text>
      </View>
    );
  }

  return (
    <View testID="projects-list">
      {scopedErrors.length > 0 ? <HostErrorsBanner errors={scopedErrors} /> : null}
      <SettingsCard>
        {hostProjects.map(({ project, host }) => (
          <ProjectRow
            key={host.projectId}
            project={project}
            host={host}
            iconDataUri={iconDataByProjectViewKey.get(project.viewKey) ?? null}
            selected={host.projectId === selectedProjectId}
            onOpenProject={onOpenProject}
          />
        ))}
      </SettingsCard>
    </View>
  );
}

function HostErrorsBanner({ errors }: { errors: ProjectHostError[] }) {
  const { t } = useTranslation();
  return (
    <View style={styles.errorsBanner} testID="projects-host-errors">
      {errors.map((error) => (
        <Text key={error.serverId} style={styles.errorsBannerText}>
          {t("settings.projectList.hostLoadFailed", {
            hostName: error.serverName,
            message: error.message,
          })}
        </Text>
      ))}
    </View>
  );
}

interface ProjectRowProps {
  project: ProjectSummary;
  host: ProjectHostEntry;
  iconDataUri: string | null;
  selected: boolean;
  onOpenProject: (projectId: string) => void;
}

function ProjectRow({ project, host, iconDataUri, selected, onOpenProject }: ProjectRowProps) {
  const { t } = useTranslation();
  const { viewKey } = project;
  const { projectName, projectId, serverId } = host;
  const { hidden, isSaving, saveFailed, setHidden } = useProjectVisibility(serverId, projectId);
  const handleNavigate = useCallback(() => {
    onOpenProject(projectId);
  }, [projectId, onOpenProject]);
  const toggleHidden = useCallback(() => setHidden(!hidden), [hidden, setHidden]);

  const leading = useMemo(
    () => (
      <View style={styles.leading}>
        <ProjectRowIcon
          iconDataUri={iconDataUri}
          projectName={projectName}
          projectViewKey={viewKey}
        />
      </View>
    ),
    [iconDataUri, projectName, viewKey],
  );
  const visibilityControl = useMemo(
    () => (
      <SettingsIconButton
        icon={hidden ? EyeOff : Eye}
        label={t(hidden ? "settings.project.visibility.show" : "settings.project.visibility.hide", {
          projectName,
        })}
        placement="beforeControl"
        onPress={toggleHidden}
        busy={isSaving}
        disabled={hidden === null}
        testID={`project-visibility-${projectId}`}
      />
    ),
    [hidden, isSaving, projectId, projectName, t, toggleHidden],
  );

  return (
    <SettingsItemRow
      leading={leading}
      label={projectName}
      summary={hidden ? t("settings.project.visibility.hidden") : undefined}
      hint={saveFailed ? t("settings.project.visibility.saveFailed") : undefined}
      hintStatus={saveFailed ? "error" : undefined}
      control={visibilityControl}
      onPress={handleNavigate}
      selected={selected}
      accessibilityLabel={t("settings.projectList.editProject", { projectName })}
      testID={`project-row-${viewKey}`}
    />
  );
}

function ProjectRowIcon({
  iconDataUri,
  projectName,
  projectViewKey,
}: {
  iconDataUri: string | null;
  projectName: string;
  projectViewKey: string;
}) {
  const initial = projectName.trim().charAt(0).toUpperCase() || "?";
  return (
    <ProjectIconView
      iconDataUri={iconDataUri}
      initial={initial}
      projectViewKey={projectViewKey}
      size={16}
      textStyle={styles.iconFallbackText}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  centered: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[6],
  },
  emptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  errorsBanner: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing[3],
    marginBottom: theme.spacing[3],
    gap: theme.spacing[1],
  },
  errorsBannerText: {
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
  },
  leading: {
    width: 16,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  iconFallbackText: {
    fontSize: theme.fontSize.sm,
  },
  spinnerColor: {
    color: theme.colors.foregroundMuted,
  },
}));
