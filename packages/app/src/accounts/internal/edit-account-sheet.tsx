import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useMutation } from "@tanstack/react-query";
import { getUploadMaxBytes } from "@/attachments/upload-limit";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { AccountAvatar } from "@/components/account-avatar";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { useToast } from "@/contexts/toast-context";
import { useFilePicker } from "@/hooks/use-file-picker";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useAccountAvatarUri } from "./avatar";
import { MAX_NAME_LENGTH, openEditProfileForm, type ProfileFormError } from "./edit-profile-form";

export interface EditAccountSheetProps {
  visible: boolean;
  onClose: () => void;
  serverId: string;
  /** The signed-in account: the host edits no one else's profile from here. */
  account: { id: string; label: string; avatarRevision: string | null };
  /** True only while the current live connection confirms `account.id` is still signed in. */
  accountConfirmed: boolean;
}

const AVATAR_SIZE = 40;

/**
 * Edits the signed-in account's name and avatar, decided together and saved once. The form lives
 * only while the sheet is open, so a closed edit never comes back on the next open.
 */
export function EditAccountSheet(props: EditAccountSheetProps) {
  if (!props.visible) return null;
  return <OpenEditAccountSheet key={`${props.serverId}:${props.account.id}`} {...props} />;
}

function OpenEditAccountSheet({
  onClose,
  serverId,
  account,
  accountConfirmed,
}: EditAccountSheetProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const client = useHostRuntimeClient(serverId);
  const { pickFiles } = useFilePicker();
  // The Devices row already loaded this image under the same key, so it is on hand at open.
  const currentAvatarUri = useAccountAvatarUri(serverId, account.id, account.avatarRevision);
  const [form] = useState(() =>
    openEditProfileForm({
      label: account.label,
      avatarRevision: account.avatarRevision,
      currentAvatarUri,
    }),
  );
  const state = useSyncExternalStore(form.subscribe, form.getState, form.getState);

  const mutation = useMutation({
    mutationFn: async () => {
      if (!accountConfirmed) {
        return false;
      }
      if (!client) {
        form.setError({ scope: "submit", reason: "connectionLost" });
        return false;
      }
      return form.save(client);
    },
    onSuccess: (saved) => {
      if (!saved) return;
      toast.show(t("accounts.profile.saved"), { variant: "success" });
      onClose();
    },
  });
  const isSaving = mutation.isPending;
  const canSave = state.canSubmit && accountConfirmed;

  const handleClose = useCallback(() => {
    if (isSaving) return;
    onClose();
  }, [isSaving, onClose]);
  const handleSubmit = useCallback(() => mutation.mutate(), [mutation]);
  const handleChooseImage = useCallback(() => {
    void form.chooseImage(async () => {
      const file = (await pickFiles())?.[0];
      if (!file) return null;
      return {
        mimeType: file.mimeType,
        readBytes: () => file.readBytes(getUploadMaxBytes(client)),
      };
    });
  }, [client, form, pickFiles]);

  const submitError =
    state.error?.scope === "submit" ? t("devices.access.changeConnectionLost") : null;
  const header = useMemo<SheetHeader>(() => ({ title: t("accounts.profile.title") }), [t]);
  const footer = useMemo(
    () => (
      <View style={styles.footer}>
        {submitError ? (
          <Alert size="sm" variant="error" description={submitError} testID="edit-profile-error" />
        ) : null}
        <View style={styles.footerActions}>
          <Button
            variant="secondary"
            style={styles.footerButton}
            onPress={handleClose}
            disabled={isSaving}
          >
            {t("common.actions.cancel")}
          </Button>
          <Button
            variant="default"
            style={styles.footerButton}
            onPress={handleSubmit}
            disabled={!canSave}
            loading={isSaving}
            testID="edit-profile-save"
          >
            {t("accounts.profile.save")}
          </Button>
        </View>
      </View>
    ),
    [canSave, handleClose, handleSubmit, isSaving, submitError, t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      visible
      onClose={handleClose}
      footer={footer}
      desktopMaxWidth={440}
      dismissible={!isSaving}
      testID="edit-profile-sheet"
    >
      <Field
        label={t("accounts.profile.name")}
        error={state.error?.scope === "name" ? errorText(state.error, t) : null}
      >
        <FormTextInput
          testID="edit-profile-name"
          accessibilityLabel={t("accounts.profile.name")}
          initialValue={state.name}
          onChangeText={form.setName}
          maxLength={MAX_NAME_LENGTH}
          editable={!isSaving}
          autoCorrect={false}
        />
      </Field>
      <Field
        label={t("accounts.profile.avatar")}
        error={state.error?.scope === "avatar" ? errorText(state.error, t) : null}
      >
        <View style={styles.avatarRow}>
          <AccountAvatar
            accountId={account.id}
            label={state.name.trim() || account.label}
            size={AVATAR_SIZE}
            imageUri={state.previewUri}
          />
          <Button
            variant="outline"
            onPress={handleChooseImage}
            disabled={isSaving}
            testID="edit-profile-choose-image"
          >
            {t("accounts.profile.chooseImage")}
          </Button>
          {state.canUseInitials ? (
            <Button
              variant="ghost"
              onPress={form.useInitials}
              disabled={isSaving}
              testID="edit-profile-use-initials"
            >
              {t("accounts.profile.useInitials")}
            </Button>
          ) : null}
        </View>
      </Field>
    </AdaptiveModalSheet>
  );
}

function errorText(error: ProfileFormError, t: (key: string) => string): string {
  return "message" in error ? error.message : t("accounts.profile.imageTooLarge");
}

const styles = StyleSheet.create((theme) => ({
  avatarRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  footer: {
    flex: 1,
    gap: theme.spacing[3],
  },
  footerActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  footerButton: {
    minWidth: 112,
  },
}));
