import { useCallback, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import {
  LinkedProjectCard,
  ProjectLinkSuggestionCard,
  projectLinkSuggestionKey,
} from "./project-link-cards";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useToast } from "@/contexts/toast-context";
import {
  projectLinkPlacementKey,
  type LocalProjectLink,
  type ProjectLinkPlacement,
  type ProjectLinkSuggestion,
} from "@/projects/local-project-links";
import { useLocalProjectLinksStore } from "@/projects/local-project-links-store";

export interface ProjectLinksSheetProps {
  visible: boolean;
  onClose: () => void;
  placements: readonly ProjectLinkPlacement[];
  suggestions: readonly ProjectLinkSuggestion[];
  links: readonly LocalProjectLink[];
}

/** Device-local link management. Git facts are displayed before a local grouping is changed. */
export function ProjectLinksSheet({
  visible,
  onClose,
  placements,
  suggestions,
  links,
}: ProjectLinksSheetProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const linkProjects = useLocalProjectLinksStore((state) => state.linkProjects);
  const unlinkProject = useLocalProjectLinksStore((state) => state.unlinkProject);
  const [pendingOperationKey, setPendingOperationKey] = useState<string | null>(null);
  const [saveError, setSaveError] = useState(false);
  const pendingOperationRef = useRef<string | null>(null);
  const canClose = useCallback(() => pendingOperationRef.current === null, []);
  const placementsByKey = useMemo(
    () => new Map(placements.map((placement) => [projectLinkPlacementKey(placement), placement])),
    [placements],
  );
  const header = useMemo<SheetHeader>(
    () => ({ title: t("settings.projectLinks.sheet.title") }),
    [t],
  );
  const handleClose = useCallback(() => {
    if (pendingOperationRef.current === null) onClose();
  }, [onClose]);
  const dismissSaveError = useCallback(() => setSaveError(false), []);
  const runProjectLinkMutation = useCallback(
    async ({
      operationKey,
      save,
      successMessage,
    }: {
      operationKey: string;
      save: () => Promise<void>;
      successMessage: string;
    }) => {
      if (pendingOperationRef.current !== null) return;

      pendingOperationRef.current = operationKey;
      setPendingOperationKey(operationKey);
      setSaveError(false);
      try {
        await save();
        toast.show(successMessage, { variant: "success" });
      } catch {
        setSaveError(true);
      } finally {
        pendingOperationRef.current = null;
        setPendingOperationKey(null);
      }
    },
    [toast],
  );
  const footer = useMemo(
    () => (
      <Button
        onPress={handleClose}
        variant="ghost"
        size="md"
        disabled={pendingOperationKey !== null}
        testID="project-links-close"
      >
        {t("common.actions.close")}
      </Button>
    ),
    [handleClose, pendingOperationKey, t],
  );

  const handleLink = useCallback(
    (suggestion: ProjectLinkSuggestion) => {
      void runProjectLinkMutation({
        operationKey: `link:${projectLinkSuggestionKey(suggestion)}`,
        save: () =>
          linkProjects({
            members: suggestion.placements.map(({ serverId, projectId }) => ({
              serverId,
              projectId,
            })),
            identity: suggestion.identity,
            placements,
          }),
        successMessage: t("settings.projectLinks.toasts.linked"),
      });
    },
    [linkProjects, placements, runProjectLinkMutation, t],
  );

  const handleUnlink = useCallback(
    (placement: Pick<ProjectLinkPlacement, "serverId" | "projectId">) => {
      void runProjectLinkMutation({
        operationKey: `unlink:${projectLinkPlacementKey(placement)}`,
        save: () => unlinkProject(placement),
        successMessage: t("settings.projectLinks.toasts.unlinked"),
      });
    },
    [runProjectLinkMutation, t, unlinkProject],
  );

  return (
    <AdaptiveModalSheet
      visible={visible}
      header={header}
      onClose={handleClose}
      canClose={canClose}
      testID="project-links-sheet"
      desktopMaxWidth={620}
      footer={footer}
    >
      <View style={styles.content}>
        {pendingOperationKey !== null ? (
          <Alert
            variant="info"
            title={t("settings.projectLinks.sheet.saving")}
            testID="project-links-saving"
          />
        ) : null}

        {saveError ? (
          <Alert
            variant="error"
            title={t("common.errors.unableToSave")}
            description={t("settings.projectLinks.sheet.saveFailed")}
            testID="project-links-save-error"
          >
            <Button
              onPress={dismissSaveError}
              variant="outline"
              size="sm"
              testID="project-links-save-error-dismiss"
            >
              {t("common.actions.dismiss")}
            </Button>
          </Alert>
        ) : null}

        <Alert
          variant="info"
          description={t("settings.projectLinks.sheet.deviceOnly")}
          testID="project-links-device-only"
        />

        {suggestions.length > 0 ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>{t("settings.projectLinks.sheet.matchesTitle")}</Text>
            <Text style={styles.sectionDescription}>
              {t("settings.projectLinks.sheet.matchesDescription")}
            </Text>
            {suggestions.map((suggestion) => (
              <ProjectLinkSuggestionCard
                key={projectLinkSuggestionKey(suggestion)}
                suggestion={suggestion}
                onLink={handleLink}
                pendingOperationKey={pendingOperationKey}
              />
            ))}
          </View>
        ) : null}

        {links.length > 0 ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>{t("settings.projectLinks.sheet.linkedTitle")}</Text>
            {links.map((link) => (
              <LinkedProjectCard
                key={link.id}
                link={link}
                placementsByKey={placementsByKey}
                onUnlink={handleUnlink}
                pendingOperationKey={pendingOperationKey}
              />
            ))}
          </View>
        ) : null}

        {suggestions.length === 0 && links.length === 0 ? (
          <Alert
            title={t("settings.projectLinks.sheet.noMatchesTitle")}
            description={t("settings.projectLinks.sheet.noMatchesDescription")}
            testID="project-links-no-matches"
          />
        ) : null}
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: {
    gap: theme.spacing[4],
    paddingBottom: theme.spacing[2],
  },
  section: {
    gap: theme.spacing[2],
  },
  sectionTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  sectionDescription: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
