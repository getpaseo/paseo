import { useCallback, useMemo, useState, type ReactElement } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import Copy from "lucide-react-native/icons/copy";
import Trash2 from "lucide-react-native/icons/trash";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import type { PageTitleParent } from "@/components/page-layout";
import { SettingsDetailHeader } from "@/components/settings";
import { SettingsRowMenu } from "@/components/settings/row-menu";
import {
  useLeaveAfterOwnAction,
  useSettingsLeave,
  useSettingsUnsavedChanges,
} from "@/components/settings/unsaved-changes";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHostRuntimeIsConnected, useHosts } from "@/runtime/host-runtime";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { AgentProfileValue } from "../internal/profile-form-model";
import { useAgentProfileActions } from "../internal/use-agent-profile-actions";
import { useAgentProfiles } from "../internal/use-agent-profiles";
import { useAgentProfileFormSession } from "../internal/use-profile-form-model";
import { AgentProfileIconButton } from "./agent-profile-appearance-field";
import { AgentProfileFormFields } from "./agent-profile-form-fields";
import { AgentProfilesNotice, unavailableMessageKey } from "./agent-profiles-notice";

const ThemedCopy = withUnistyles(Copy);
const ThemedTrash2 = withUnistyles(Trash2);
const destructiveIconColorMapping = (theme: Theme) => ({ color: theme.colors.destructive });
const duplicateMenuIcon = <ThemedCopy size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const removeMenuIcon = <ThemedTrash2 size={ICON_SIZE.sm} uniProps={destructiveIconColorMapping} />;

export interface AgentProfilePageProps {
  serverId: string;
  /** `null` for a profile that has not been saved yet. */
  profileId: string | null;
  onBack: () => void;
  onOpenProfile: (profileId: string) => void;
}

/** One agent profile: the page that creates or edits it. */
export function AgentProfilePage(props: AgentProfilePageProps): ReactElement {
  const { serverId, profileId } = props;
  // The route can stay mounted while it moves between profiles.
  const key = profileId === null ? `${serverId}:new` : `${serverId}:edit:${profileId}`;
  return <ProfilePage key={key} {...props} />;
}

/** What the form opened on. */
type OpenedProfile = { mode: "create" } | { mode: "edit"; profile: AgentProfile };

function findProfileToOpen(
  profiles: readonly AgentProfile[],
  profileId: string | null,
): OpenedProfile | null {
  if (profileId === null) {
    return { mode: "create" };
  }
  const profile = profiles.find((entry) => entry.id === profileId);
  return profile ? { mode: "edit", profile } : null;
}

function ProfilePage({ serverId, profileId, onBack, onOpenProfile }: AgentProfilePageProps) {
  const { t } = useTranslation();
  const isHostFound = useHosts().some((host) => host.serverId === serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { profiles, isSupported } = useAgentProfiles(serverId);
  const isAvailable = isConnected && isSupported;
  const arrived = isAvailable && profiles ? findProfileToOpen(profiles, profileId) : null;
  // The form keeps what it opened on, so a profile removed elsewhere or a dropped connection leaves
  // the draft on screen.
  const [opened, setOpened] = useState(arrived);
  if (!opened && arrived) {
    setOpened(arrived);
  }
  // Held here because a new draft remounts the form, and this has to outlive it.
  const leaveAfterOwnAction = useLeaveAfterOwnAction();
  const [draftNumber, setDraftNumber] = useState(0);

  const leaveForList = useCallback(
    () => leaveAfterOwnAction(onBack),
    [leaveAfterOwnAction, onBack],
  );
  const leaveForCopy = useCallback(
    (copyId: string) => {
      // The user agreed to discard the draft, so Back from the copy shows what is saved.
      setDraftNumber((current) => current + 1);
      leaveAfterOwnAction(() => onOpenProfile(copyId));
    },
    [leaveAfterOwnAction, onOpenProfile],
  );

  const parent = useMemo<PageTitleParent>(
    () => ({
      label: t("settings.host.agentProfiles.sectionTitle"),
      accessibilityLabel: t("settings.host.agentProfiles.backToProfiles"),
      onPress: onBack,
      testID: "agent-profile-back",
    }),
    [onBack, t],
  );

  if (isHostFound && opened) {
    return (
      <ProfileForm
        key={draftNumber}
        serverId={serverId}
        opened={opened}
        parent={parent}
        onSaved={leaveForList}
        onRemoved={leaveForList}
        onDuplicated={leaveForCopy}
      />
    );
  }

  let message = t("settings.host.agentProfiles.notFound");
  if (!isHostFound) {
    message = t("settings.host.notFound");
  } else if (!isAvailable) {
    message = t(unavailableMessageKey(isConnected));
  } else if (!profiles) {
    message = t("common.loading");
  }
  return (
    <View testID="agent-profile-page">
      <SettingsDetailHeader parent={parent} />
      <AgentProfilesNotice message={message} />
    </View>
  );
}

function ProfileForm({
  serverId,
  opened,
  parent,
  onSaved,
  onRemoved,
  onDuplicated,
}: {
  serverId: string;
  opened: OpenedProfile;
  parent: PageTitleParent;
  onSaved: () => void;
  onRemoved: () => void;
  onDuplicated: (copyId: string) => void;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const actions = useAgentProfileActions(serverId);
  const { confirmAction } = useSettingsLeave();
  const profile = opened.mode === "edit" ? opened.profile : undefined;

  const handleSave = useCallback(
    async (value: AgentProfileValue) => {
      await actions.save(profile?.id ?? null, value);
    },
    [actions, profile],
  );
  const { model, state, isDirty, save, duplicate, remove } = useAgentProfileFormSession({
    serverId,
    mode: opened.mode,
    profile,
    onSave: handleSave,
    onSaved,
  });

  useSettingsUnsavedChanges({
    isDirty,
    title: t("settings.host.agentProfiles.discardTitle"),
    message: t("settings.host.agentProfiles.discardMessage"),
    confirmLabel: t("settings.host.agentProfiles.discardConfirm"),
  });

  const handleSavePress = useCallback(() => {
    void save();
  }, [save]);

  const handleDuplicate = useCallback(() => {
    const run = async () => {
      const copyId = await duplicate();
      if (copyId !== null) onDuplicated(copyId);
    };
    confirmAction(() => void run());
  }, [confirmAction, duplicate, onDuplicated]);

  const handleRemove = useCallback(() => {
    if (!profile) return;
    const run = async () => {
      if ((await actions.confirmRemove(profile)) && (await remove())) onRemoved();
    };
    void run();
  }, [actions, onRemoved, profile, remove]);

  const handleAppearanceChange = useCallback(
    (value: { icon: string; color: string }) => model.setAppearance(value),
    [model],
  );

  const title =
    state.name.trim() ||
    (profile
      ? t("settings.host.agentProfiles.editProfileTitle")
      : t("settings.host.agentProfiles.addProfileTitle"));

  const icon = useMemo(
    () => (
      <AgentProfileIconButton
        label={t("settings.host.agentProfiles.iconLabel")}
        icon={state.icon}
        color={state.color}
        provider={state.provider || undefined}
        serverId={serverId}
        onChange={handleAppearanceChange}
        variant="hero"
        disabled={state.isSubmitting}
        triggerTestID="agent-profile-icon-trigger"
      />
    ),
    [
      handleAppearanceChange,
      serverId,
      state.color,
      state.icon,
      state.isSubmitting,
      state.provider,
      t,
    ],
  );

  const menu = useMemo(
    () =>
      profile ? (
        <SettingsRowMenu
          placement="heading"
          label={t("settings.host.agentProfiles.profileActions", { name: title })}
          disabled={state.isSubmitting}
          testID="agent-profile-page-more"
        >
          <DropdownMenuItem
            leading={duplicateMenuIcon}
            onSelect={handleDuplicate}
            testID="agent-profile-page-duplicate"
          >
            {t("settings.host.agentProfiles.duplicate")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            destructive
            leading={removeMenuIcon}
            onSelect={handleRemove}
            testID="agent-profile-page-remove"
          >
            {t("settings.host.agentProfiles.remove")}
          </DropdownMenuItem>
        </SettingsRowMenu>
      ) : undefined,
    [handleDuplicate, handleRemove, profile, state.isSubmitting, t, title],
  );

  const isSaving = state.pendingWrite === "save";

  return (
    <View testID="agent-profile-page">
      <SettingsDetailHeader
        parent={parent}
        icon={icon}
        title={title}
        titleTestID="agent-profile-title"
        actions={menu}
      />
      <AgentProfileFormFields
        serverId={serverId}
        model={model}
        state={state}
        showInlineIcon={false}
        collapsibleDefaults={isCompact && opened.mode === "create"}
      />
      <View style={styles.footer}>
        <Button
          variant="default"
          disabled={!state.canSubmit}
          loading={isSaving}
          onPress={handleSavePress}
          testID="agent-profile-save-button"
        >
          {isSaving
            ? t("settings.host.agentProfiles.saving")
            : t("settings.host.agentProfiles.save")}
        </Button>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    marginTop: theme.spacing[4],
    marginBottom: theme.spacing[8],
    flexDirection: "row",
    justifyContent: "flex-end",
  },
}));
