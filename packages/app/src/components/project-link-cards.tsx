import { useCallback } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  isValidLocalProjectLink,
  projectLinkPlacementKey,
  type LocalProjectLink,
  type ProjectLinkPlacement,
  type ProjectLinkSuggestion,
} from "@/projects/local-project-links";

export function ProjectLinkSuggestionCard({
  suggestion,
  onLink,
  pendingOperationKey,
}: {
  suggestion: ProjectLinkSuggestion;
  onLink: (suggestion: ProjectLinkSuggestion) => void;
  pendingOperationKey: string | null;
}) {
  const { t } = useTranslation();
  const handleLink = useCallback(() => onLink(suggestion), [onLink, suggestion]);
  const operationKey = `link:${projectLinkSuggestionKey(suggestion)}`;
  return (
    <View style={styles.card} testID="project-link-suggestion">
      <ProjectIdentityRows
        remoteDisplay={
          suggestion.placements[0]?.identity?.remoteDisplay ?? suggestion.identity.repository
        }
        subdirectory={suggestion.identity.subdirectory}
      />
      <View style={styles.hostRows}>
        {suggestion.placements.map((placement) => (
          <ProjectPlacementRow key={projectLinkPlacementKey(placement)} placement={placement} />
        ))}
      </View>
      <Button
        onPress={handleLink}
        variant="outline"
        size="sm"
        disabled={pendingOperationKey !== null}
        loading={pendingOperationKey === operationKey}
        testID={`project-link-${suggestion.placements.map(projectLinkPlacementKey).join("-")}`}
      >
        {t("settings.projectLinks.sheet.linkProjects", { count: suggestion.placements.length })}
      </Button>
    </View>
  );
}

export function LinkedProjectCard({
  link,
  placementsByKey,
  onUnlink,
  pendingOperationKey,
}: {
  link: LocalProjectLink;
  placementsByKey: ReadonlyMap<string, ProjectLinkPlacement>;
  onUnlink: (placement: Pick<ProjectLinkPlacement, "serverId" | "projectId">) => void;
  pendingOperationKey: string | null;
}) {
  const { t } = useTranslation();
  const valid = isValidLocalProjectLink(link, placementsByKey);
  return (
    <View style={styles.card} testID={`project-link-${link.id}`}>
      <ProjectIdentityRows
        remoteDisplay={link.identity.repository}
        subdirectory={link.identity.subdirectory}
      />
      {!valid ? (
        <Alert
          variant="warning"
          title={t("settings.projectLinks.sheet.needsReviewTitle")}
          description={t("settings.projectLinks.sheet.needsReviewDescription")}
        />
      ) : null}
      <View style={styles.hostRows}>
        {link.members.map((member) => {
          const placement = placementsByKey.get(projectLinkPlacementKey(member));
          return (
            <LinkedProjectMember
              key={projectLinkPlacementKey(member)}
              member={member}
              placement={placement ?? null}
              onUnlink={onUnlink}
              pendingOperationKey={pendingOperationKey}
            />
          );
        })}
      </View>
    </View>
  );
}

function LinkedProjectMember({
  member,
  placement,
  onUnlink,
  pendingOperationKey,
}: {
  member: Pick<ProjectLinkPlacement, "serverId" | "projectId">;
  placement: ProjectLinkPlacement | null;
  onUnlink: (placement: Pick<ProjectLinkPlacement, "serverId" | "projectId">) => void;
  pendingOperationKey: string | null;
}) {
  const { t } = useTranslation();
  const handleUnlink = useCallback(() => onUnlink(member), [member, onUnlink]);
  const operationKey = `unlink:${projectLinkPlacementKey(member)}`;
  return (
    <View style={styles.linkedHostRow}>
      {placement ? (
        <ProjectPlacementRow placement={placement} />
      ) : (
        <View style={styles.missingPlacement}>
          <Text style={styles.hostName}>{member.serverId}</Text>
          <Text style={styles.missingText}>
            {t("settings.projectLinks.sheet.projectUnavailable")}
          </Text>
        </View>
      )}
      <Button
        onPress={handleUnlink}
        variant="ghost"
        size="sm"
        disabled={pendingOperationKey !== null}
        loading={pendingOperationKey === operationKey}
        testID={`project-unlink-${projectLinkPlacementKey(member)}`}
      >
        {t("settings.projectLinks.sheet.unlink")}
      </Button>
    </View>
  );
}

export function projectLinkSuggestionKey(suggestion: ProjectLinkSuggestion): string {
  return JSON.stringify(suggestion.placements.map(projectLinkPlacementKey));
}

function ProjectIdentityRows({
  remoteDisplay,
  subdirectory,
}: {
  remoteDisplay: string;
  subdirectory: string;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.identityRows}>
      <LabelValue label={t("settings.projectLinks.sheet.remote")} value={remoteDisplay} />
      <LabelValue
        label={t("settings.projectLinks.sheet.subdirectory")}
        value={subdirectory || "."}
      />
    </View>
  );
}

function ProjectPlacementRow({ placement }: { placement: ProjectLinkPlacement }) {
  const { t } = useTranslation();
  return (
    <View style={styles.placementRow}>
      <Text style={styles.hostName} numberOfLines={1}>
        {placement.serverName}
      </Text>
      <LabelValue label={t("settings.projectLinks.sheet.path")} value={placement.projectRootPath} />
      {placement.identity ? (
        <LabelValue
          label={t("settings.projectLinks.sheet.remote")}
          value={placement.identity.remoteDisplay}
        />
      ) : null}
    </View>
  );
}

function LabelValue({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.labelValue}>
      <Text style={styles.label}>{label}</Text>
      <Text style={styles.value} selectable numberOfLines={2}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    gap: theme.spacing[3],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.xl,
    borderWidth: theme.borderWidth[1],
    padding: theme.spacing[3],
  },
  identityRows: {
    gap: theme.spacing[2],
  },
  hostRows: {
    gap: theme.spacing[2],
  },
  linkedHostRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
  },
  placementRow: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  missingPlacement: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  hostName: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  missingText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  labelValue: {
    gap: 2,
  },
  label: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  value: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
  },
}));
