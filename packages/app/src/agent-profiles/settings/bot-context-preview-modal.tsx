import { useCallback, useEffect, useState, type ReactElement, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { withUnistyles } from "react-native-unistyles";
import type { AgentProfile, BotContextPreviewPayload } from "@getpaseo/client";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { StatusBadge } from "@/components/ui/status-badge";
import { useBotApi } from "../internal/bot-api";
import { toErrorMessage } from "@/utils/error-messages";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { BotModalBody, useBotSheetHeader } from "./bot-modal-chrome";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

function PreviewSection({ title, children }: { title: string; children: ReactNode }): ReactElement {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {children}
    </View>
  );
}

function PreviewText({ value, empty }: { value: string; empty: string }): ReactElement {
  return (
    <Text style={styles.previewText} selectable>
      {value.trim() || empty}
    </Text>
  );
}

function ToolBadges({ tools, empty }: { tools: readonly string[]; empty: string }): ReactElement {
  return (
    <View style={styles.badges}>
      {tools.length === 0 ? <Text style={styles.muted}>{empty}</Text> : null}
      {tools.map((tool) => (
        <StatusBadge key={tool} label={tool} />
      ))}
    </View>
  );
}

export function BotContextPreviewModal({
  serverId,
  visible,
  bot,
  projectId,
  projectPath,
  onClose,
}: {
  serverId: string;
  visible: boolean;
  bot: AgentProfile;
  projectId?: string;
  projectPath?: string;
  onClose: () => void;
}): ReactElement | null {
  const { t } = useTranslation();
  const api = useBotApi(serverId);
  const [preview, setPreview] = useState<BotContextPreviewPayload | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!visible || !api) return;
    let active = true;
    setPending(true);
    setError(null);
    const load = async () => {
      try {
        const result = await api.context.preview({
          botId: bot.id,
          profileOverride: bot,
          ...(projectId ? { projectId } : {}),
          ...(projectPath ? { projectPath } : {}),
        });
        if (!active) return;
        if (result.error) throw new Error(result.error);
        setPreview(result);
      } catch (reason) {
        if (active) setError(toErrorMessage(reason));
      } finally {
        if (active) setPending(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [api, bot, projectId, projectPath, revision, visible]);

  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const header = useBotSheetHeader(t("botEnhancements.workshop.contextPreview"));
  if (!visible) return null;
  const empty = t("botEnhancements.workshop.empty");

  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onClose}
      desktopMaxWidth={680}
      testID="bot-context-preview-modal"
    >
      <BotModalBody>
        <Button variant="outline" size="sm" onPress={refresh} disabled={pending}>
          {t("botEnhancements.workshop.refresh")}
        </Button>
        {pending ? <ThemedLoadingSpinner size="small" uniProps={mutedIconColorMapping} /> : null}
        {error ? <Text style={styles.error}>{error}</Text> : null}
        {preview ? (
          <>
            <PreviewSection title={t("botEnhancements.workshop.systemPrompt")}>
              <PreviewText value={preview.systemPromptPreview} empty={empty} />
            </PreviewSection>
            <PreviewSection title={t("botEnhancements.workshop.skillsPrompt")}>
              <PreviewText value={preview.skillsPromptPreview} empty={empty} />
            </PreviewSection>
            <PreviewSection title={t("botEnhancements.workshop.projectMemory")}>
              <PreviewText value={preview.projectMemoryPreview} empty={empty} />
            </PreviewSection>
            <PreviewSection title={t("botEnhancements.workshop.delegationRules")}>
              <PreviewText value={preview.delegationPromptPreview} empty={empty} />
            </PreviewSection>
            <PreviewSection title={t("botEnhancements.workshop.enabledTools")}>
              <ToolBadges tools={preview.enabledTools} empty={empty} />
            </PreviewSection>
            <PreviewSection title={t("botEnhancements.workshop.disabledTools")}>
              <ToolBadges tools={preview.disabledTools} empty={empty} />
            </PreviewSection>
            <PreviewSection title={t("botEnhancements.workshop.localSkills")}>
              <PreviewText value={preview.localSkills.join("\n")} empty={empty} />
            </PreviewSection>
          </>
        ) : null}
      </BotModalBody>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[4], paddingVertical: theme.spacing[2] },
  section: { gap: theme.spacing[2] },
  sectionTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  previewText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm, lineHeight: 20 },
  badges: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[1] },
  muted: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
}));
