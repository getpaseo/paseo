import { useCallback, useRef, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentPlanReviewAction } from "@getpaseo/protocol/messages";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import type { PendingPermission } from "@/types/shared";

export function PlanReviewForm({
  permission,
  client,
  isAwaitingReview,
  isCompact,
  draft,
  onChangeDraft,
  onClose,
  onSubmitSuccess,
  onImplement,
}: {
  permission: PendingPermission;
  client: Pick<DaemonClient, "reviewAgentPlan" | "cancelAgent"> | null;
  isAwaitingReview: boolean;
  isCompact: boolean;
  draft: string;
  onChangeDraft: (text: string) => void;
  onClose: () => void;
  onSubmitSuccess: () => void;
  onImplement?: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);
  const [submittingAction, setSubmittingAction] = useState<
    AgentPlanReviewAction | "implement" | null
  >(null);
  const [isStopping, setIsStopping] = useState(false);
  const submitting = useRef(false);
  const stopping = useRef(false);
  const placeholder = t("agentStream.permission.feedbackPlaceholder");
  const isSubmitting = submittingAction !== null;
  const isBusy = isSubmitting || isStopping;
  const stale = !isAwaitingReview && !isSubmitting;
  const errorText = error ?? (stale ? t("agentStream.permission.stalePlan") : null);
  const hasFeedback = draft.trim().length > 0;
  const submitDisabled = isBusy || stale || !client;
  const implementationAction = hasFeedback ? "implement_with_notes" : "implement";

  const submit = useCallback(
    async (action: AgentPlanReviewAction | "implement") => {
      if (submitting.current || stopping.current || !client || !isAwaitingReview) return;
      if (action === "implement" ? !onImplement : !hasFeedback) return;
      submitting.current = true;
      setSubmittingAction(action);
      setError(null);
      try {
        if (action === "implement") {
          await onImplement?.();
        } else {
          await client.reviewAgentPlan({
            agentId: permission.agentId,
            permissionRequestId: permission.request.id,
            action,
            text: draft,
          });
        }
        onSubmitSuccess();
      } catch (failure) {
        setError(
          failure instanceof Error ? failure.message : t("agentStream.permission.planReviewFailed"),
        );
      } finally {
        submitting.current = false;
        setSubmittingAction(null);
      }
    },
    [client, draft, hasFeedback, isAwaitingReview, onImplement, onSubmitSuccess, permission, t],
  );
  const requestChanges = useCallback(() => submit("request_changes"), [submit]);
  const implement = useCallback(() => submit(implementationAction), [implementationAction, submit]);
  const stop = useCallback(async () => {
    if (!client || !submitting.current || stopping.current) return;
    stopping.current = true;
    setIsStopping(true);
    setError(null);
    try {
      await client.cancelAgent(permission.agentId);
    } catch (failure) {
      const message =
        failure instanceof Error ? failure.message : t("agentStream.backgroundWork.stopError");
      setError((current) => current ?? message);
    } finally {
      stopping.current = false;
      setIsStopping(false);
    }
  }, [client, permission.agentId, t]);
  const exitButton = isBusy ? (
    <Button
      size="sm"
      variant="outline"
      onPress={stop}
      disabled={!client}
      loading={isStopping}
      accessibilityLabel={t(
        isStopping ? "composer.cancel.cancelingAgent" : "composer.cancel.stopAgent",
      )}
    >
      {t("composer.cancel.stopAgent")}
    </Button>
  ) : (
    <Button size="sm" variant="ghost" onPress={onClose}>
      {t("common.actions.cancel")}
    </Button>
  );

  return (
    <View style={styles.form}>
      <FormTextInput
        accessibilityLabel={placeholder}
        autoFocus
        multiline
        numberOfLines={3}
        editable={!isBusy}
        placeholder={placeholder}
        initialValue={draft}
        onChangeText={onChangeDraft}
        testID="plan-review-input"
      />
      {errorText ? (
        <Text accessibilityRole="alert" style={styles.error} testID="plan-review-error">
          {errorText}
        </Text>
      ) : null}
      <View style={isCompact ? styles.compactActions : styles.actions}>
        {isCompact ? null : exitButton}
        <Button
          size={isCompact ? "md" : "sm"}
          variant="outline"
          onPress={requestChanges}
          loading={submittingAction === "request_changes"}
          disabled={submitDisabled || !hasFeedback}
          testID="plan-review-submit-changes"
        >
          {t("agentStream.permission.requestChanges")}
        </Button>
        <Button
          size={isCompact ? "md" : "sm"}
          variant="outline"
          onPress={implement}
          loading={submittingAction === implementationAction}
          disabled={submitDisabled || (!hasFeedback && !onImplement)}
          testID="plan-review-submit-implementation"
        >
          {t(
            hasFeedback
              ? "agentStream.permission.implementWithNotes"
              : "agentStream.permission.implement",
          )}
        </Button>
        {isCompact ? exitButton : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  form: {
    gap: theme.spacing[2],
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  compactActions: {
    gap: theme.spacing[2],
  },
  error: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.sm,
  },
}));
