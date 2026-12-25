import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import type { AgentProfileValue } from "../internal/profile-form-model";
import { useAgentProfileFormSession } from "../internal/use-profile-form-model";
import { AgentProfileFormFields } from "./agent-profile-form-fields";

export interface AgentProfileEditModalProps {
  serverId: string;
  /** The profile to edit, or null while the sheet is closed. */
  profile: AgentProfile | null;
  onClose: () => void;
  onSave: (value: AgentProfileValue) => Promise<void>;
  onRemove: (profileId: string) => void;
}

type OpenEditModalProps = AgentProfileEditModalProps & { profile: AgentProfile };

function isOpen(props: AgentProfileEditModalProps): props is OpenEditModalProps {
  return props.profile !== null;
}

/**
 * Edits one profile in a sheet, from the composer's model picker. The body is keyed on the profile
 * id, so every open constructs a form model seeded from that record.
 */
export function AgentProfileEditModal(props: AgentProfileEditModalProps): ReactElement | null {
  const [renderedProps, setRenderedProps] = useState<OpenEditModalProps | null>(() =>
    isOpen(props) ? props : null,
  );
  const [sheetVisible, setSheetVisible] = useState(isOpen(props));
  const livePropsRef = useRef(props);
  const closeRequestedRef = useRef(false);
  livePropsRef.current = props;

  useEffect(() => {
    if (isOpen(props)) {
      if (closeRequestedRef.current) {
        return;
      }
      setRenderedProps(props);
      setSheetVisible(true);
      return;
    }
    if (renderedProps) {
      setSheetVisible(false);
    }
  }, [props, renderedProps]);

  const requestClose = useCallback(() => {
    closeRequestedRef.current = true;
    setSheetVisible(false);
  }, []);

  const handleDismiss = useCallback(() => {
    const dismissedProps = livePropsRef.current;
    closeRequestedRef.current = false;
    setRenderedProps(null);
    setSheetVisible(false);
    if (isOpen(dismissedProps)) {
      dismissedProps.onClose();
    }
  }, []);

  if (!renderedProps) {
    return null;
  }

  const activeProps = isOpen(props) ? props : renderedProps;

  return (
    <OpenAgentProfileEditModal
      key={activeProps.profile.id}
      {...activeProps}
      visible={sheetVisible}
      onClose={requestClose}
      onDismiss={handleDismiss}
    />
  );
}

function OpenAgentProfileEditModal({
  serverId,
  visible,
  profile,
  onSave,
  onClose,
  onDismiss,
  onRemove,
}: OpenEditModalProps & { visible: boolean; onDismiss: () => void }): ReactElement {
  const { t } = useTranslation();
  const { model, state, save } = useAgentProfileFormSession({
    serverId,
    mode: "edit",
    profile,
    onSave,
    onSaved: onClose,
  });

  const sheetHeader = useMemo<SheetHeader>(
    () => ({ title: t("settings.host.agentProfiles.editProfileTitle") }),
    [t],
  );

  const handleSavePress = useCallback(() => {
    void save();
  }, [save]);

  const handleCancel = useCallback(() => {
    if (state.isSubmitting) {
      return;
    }
    onClose();
  }, [onClose, state.isSubmitting]);

  const handleRemove = useCallback(() => onRemove(profile.id), [onRemove, profile.id]);

  const footer = useMemo(
    () => (
      <View style={styles.footer}>
        <View style={styles.footerStart}>
          <Button
            variant="outline"
            onPress={handleRemove}
            disabled={state.isSubmitting}
            testID="agent-profile-modal-remove-button"
          >
            {t("settings.host.agentProfiles.remove")}
          </Button>
        </View>
        <View style={styles.footerEnd}>
          <Button
            variant="secondary"
            onPress={handleCancel}
            disabled={state.isSubmitting}
            testID="agent-profile-cancel-button"
          >
            {t("common.actions.cancel")}
          </Button>
          <Button
            variant="default"
            onPress={handleSavePress}
            disabled={!state.canSubmit}
            loading={state.isSubmitting}
            testID="agent-profile-save-button"
          >
            {t("settings.host.agentProfiles.save")}
          </Button>
        </View>
      </View>
    ),
    [handleCancel, handleRemove, handleSavePress, state.canSubmit, state.isSubmitting, t],
  );

  return (
    <AdaptiveModalSheet
      visible={visible}
      header={sheetHeader}
      footer={footer}
      onClose={handleCancel}
      onDismiss={onDismiss}
      desktopMaxWidth={500}
      testID="agent-profile-edit-modal"
    >
      <AgentProfileFormFields serverId={serverId} model={model} state={state} />
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  footerStart: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  footerEnd: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
}));
