import { useCallback, useMemo, type ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProfile, PaseoBotActions } from "@getpaseo/client";
import { Button } from "@/components/ui/button";
import { settingsStyles } from "@/styles/settings";
import {
  createSopProposalController,
  type SopProposalState,
} from "@/agent-profiles/internal/bot-operation-models";
import type { SopField, SopProposal } from "@/agent-profiles/internal/bot-workshop";
import { useBotOperationModel } from "@/agent-profiles/internal/use-bot-operation-model";

const FIELDS: readonly SopField[] = ["skillInstructions", "placeholder", "notes"];

export function BotSopProposalCard({
  proposal,
  api,
  onApplied,
}: {
  proposal: SopProposal;
  api: Pick<PaseoBotActions, "sop">;
  onApplied?: (bot: AgentProfile) => void;
}): ReactElement | null {
  const { t } = useTranslation();
  const { model, state } = useBotOperationModel<
    SopProposalState,
    ReturnType<typeof createSopProposalController>
  >(() => createSopProposalController({ proposal, api, onApplied }));
  const apply = useCallback(() => void model.apply(), [model]);
  const changes = useMemo(
    () =>
      FIELDS.flatMap((field) => {
        const before = proposal.current[field];
        const after = proposal.proposed[field];
        return before === after || after === undefined
          ? []
          : [{ field, before: before ?? "", after }];
      }),
    [proposal],
  );
  if (state.dismissed) return null;
  const pending = state.status === "pending";
  return (
    <View style={settingsStyles.card} testID="bot-sop-proposal-card">
      <View style={styles.body}>
        <Text style={styles.title}>{t("botEnhancements.sop.title")}</Text>
        <Text style={styles.summary}>{proposal.summary}</Text>
        {proposal.botName ? <Text style={styles.muted}>{proposal.botName}</Text> : null}
        {changes.map((change) => (
          <View key={change.field} style={styles.change}>
            <Text style={styles.fieldLabel}>{t(`botEnhancements.sop.${change.field}`)}</Text>
            <View style={styles.comparison}>
              <View style={styles.comparisonColumn}>
                <Text style={styles.muted}>{t("botEnhancements.sop.before")}</Text>
                <Text style={styles.diffText}>{change.before || "—"}</Text>
              </View>
              <View style={styles.comparisonColumn}>
                <Text style={styles.muted}>{t("botEnhancements.sop.after")}</Text>
                <Text style={styles.diffText}>{change.after || "—"}</Text>
              </View>
            </View>
          </View>
        ))}
        {state.status === "success" ? (
          <Text style={styles.success}>{t("botEnhancements.sop.applied")}</Text>
        ) : null}
        {state.errorCode ? (
          <Text style={styles.error}>{t("botEnhancements.sop.error")}</Text>
        ) : null}
        <View style={styles.actions}>
          <Button variant="secondary" disabled={pending} onPress={model.dismiss}>
            {t("botEnhancements.sop.dismiss")}
          </Button>
          <Button
            variant="default"
            loading={pending}
            disabled={state.status === "success"}
            onPress={apply}
            testID="bot-sop-apply"
          >
            {t("botEnhancements.sop.apply")}
          </Button>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { padding: theme.spacing[4], gap: theme.spacing[3] },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  summary: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  muted: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  change: { gap: theme.spacing[2] },
  fieldLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  comparison: { flexDirection: "row", gap: theme.spacing[3], alignItems: "flex-start" },
  comparisonColumn: { flex: 1, minWidth: 0, gap: theme.spacing[1] },
  diffText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm, lineHeight: 19 },
  actions: { flexDirection: "row", justifyContent: "flex-end", gap: theme.spacing[2] },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
  success: { color: theme.colors.statusSuccess, fontSize: theme.fontSize.sm },
}));
