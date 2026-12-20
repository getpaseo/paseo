import { useCallback, useEffect, useState, type ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentProfile, BotRevisionEntry } from "@getpaseo/client";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useBotApi } from "../internal/bot-api";
import { botDiffFieldKey, botRevisionSourceKey, diffBotProfiles } from "../internal/bot-workshop";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { BotModalBody, useBotSheetHeader } from "./bot-modal-chrome";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

function RevisionRow({
  revision,
  current,
  restoring,
  restoreDisabled,
  onRestore,
}: {
  revision: BotRevisionEntry;
  current: AgentProfile;
  restoring: boolean;
  restoreDisabled: boolean;
  onRestore: (revisionId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const changes = diffBotProfiles(current, revision.snapshot);
  const handleRestore = useCallback(
    () => onRestore(revision.revisionId),
    [onRestore, revision.revisionId],
  );
  const source = t(
    `botEnhancements.workshop.revisionSources.${botRevisionSourceKey(revision.source)}`,
  );
  const hint = `${source}${revision.summary ? ` · ${revision.summary}` : ""}`;
  const diff =
    changes.length === 0
      ? t("botEnhancements.workshop.noChanges")
      : t("botEnhancements.workshop.changedFields", {
          fields: changes
            .map((change) =>
              t(`botEnhancements.workshop.diffFields.${botDiffFieldKey(change.field)}`),
            )
            .join(", "),
        });
  return (
    <SettingsCard>
      <View style={styles.revision}>
        <SettingsRow label={new Date(revision.createdAt).toLocaleString()} hint={hint}>
          <Button
            variant="outline"
            size="sm"
            loading={restoring}
            disabled={restoreDisabled}
            onPress={handleRestore}
            testID={`bot-restore-${revision.revisionId}`}
          >
            {t("botEnhancements.workshop.restore")}
          </Button>
        </SettingsRow>
        <Text style={styles.diff}>{diff}</Text>
      </View>
    </SettingsCard>
  );
}

export function BotRevisionsModal({
  serverId,
  visible,
  bot,
  onClose,
  onRestored,
}: {
  serverId: string;
  visible: boolean;
  bot: AgentProfile;
  onClose: () => void;
  onRestored: (bot: AgentProfile) => void | Promise<void>;
}): ReactElement | null {
  const { t } = useTranslation();
  const api = useBotApi(serverId);
  const [revisions, setRevisions] = useState<BotRevisionEntry[]>([]);
  const [pending, setPending] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const header = useBotSheetHeader(t("botEnhancements.workshop.revisions"));

  const load = useCallback(async () => {
    if (!api) return;
    setPending(true);
    setError(null);
    try {
      const result = await api.revisions.list(bot.id);
      if (result.error) throw new Error(result.error);
      setRevisions(result.revisions);
    } catch {
      setError(t("botEnhancements.workshop.revisionsError"));
    } finally {
      setPending(false);
    }
  }, [api, bot.id, t]);

  useEffect(() => {
    if (visible) void load();
  }, [load, visible]);

  const restore = useCallback(
    async (revisionId: string) => {
      if (!api) return;
      setRestoringId(revisionId);
      setError(null);
      setNotice(null);
      try {
        const result = await api.revisions.rollback(bot.id, revisionId);
        if (result.error || !result.bot) {
          throw new Error(result.error ?? t("botEnhancements.workshop.restoreError"));
        }
        await onRestored(result.bot);
        setNotice(t("botEnhancements.workshop.restored"));
        await load();
      } catch {
        setError(t("botEnhancements.workshop.restoreError"));
      } finally {
        setRestoringId(null);
      }
    },
    [api, bot.id, load, onRestored, t],
  );
  const handleRestore = useCallback((revisionId: string) => void restore(revisionId), [restore]);

  if (!visible) return null;
  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onClose}
      desktopMaxWidth={620}
      testID="bot-revisions-modal"
    >
      <BotModalBody>
        {pending ? <ThemedLoadingSpinner size="small" uniProps={mutedIconColorMapping} /> : null}
        {error ? <Text style={styles.error}>{error}</Text> : null}
        {notice ? <Text style={styles.success}>{notice}</Text> : null}
        {!pending && revisions.length === 0 ? (
          <Text style={styles.muted}>{t("botEnhancements.workshop.noRevisions")}</Text>
        ) : null}
        <View style={styles.list}>
          {revisions.map((revision) => (
            <RevisionRow
              key={revision.revisionId}
              revision={revision}
              current={bot}
              restoring={restoringId === revision.revisionId}
              restoreDisabled={restoringId !== null}
              onRestore={handleRestore}
            />
          ))}
        </View>
      </BotModalBody>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  list: { gap: theme.spacing[2] },
  revision: { paddingBottom: theme.spacing[2] },
  diff: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[3],
  },
  muted: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
  success: { color: theme.colors.statusSuccess, fontSize: theme.fontSize.sm },
}));
