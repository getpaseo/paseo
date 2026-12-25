import { useCallback, useMemo, useState, type ReactElement } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { useNavigation } from "expo-router/react-navigation";
import Copy from "lucide-react-native/icons/copy";
import Trash2 from "lucide-react-native/icons/trash";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import type { PageTitleParent } from "@/components/page-layout";
import { SettingsDetailHeader } from "@/components/settings/detail-header";
import { SettingsRowMenu } from "@/components/settings/row-menu";
import { useSettingsLeave, useSettingsUnsavedChanges } from "@/components/settings/unsaved-changes";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useCommittedKeyGuard } from "@/hooks/use-committed-key-guard";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { generateAgentProfileId } from "../internal/profile-id";
import type { AgentProfileValue } from "../internal/profile-form-model";
import { useAgentProfiles } from "../internal/use-agent-profiles";
import { useAgentProfileFormSession } from "../internal/use-profile-form-model";
import { AgentProfileIconButton } from "./agent-profile-appearance-field";
import { AgentProfileFormFields } from "./agent-profile-form-fields";
import { AgentProfilesNotice } from "./agent-profiles-notice";
import { useAgentProfileActions } from "./use-agent-profile-actions";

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
  /** Shows another profile's page in this one's place. */
  onOpenProfile: (profileId: string) => void;
}

/** One agent profile: the page that creates or edits it. */
export function AgentProfilePage(props: AgentProfilePageProps): ReactElement {
  // The route stays mounted while it moves between profiles.
  return <ProfilePage key={`${props.serverId}:${props.profileId}`} {...props} />;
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
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { profiles, isSupported } = useAgentProfiles(serverId);
  const isAvailable = isConnected && isSupported;
  const arrived = isAvailable && profiles ? findProfileToOpen(profiles, profileId) : null;
  // The form keeps what it opened on, so a later change to the list or a dropped connection leaves
  // the draft where it is.
  const [opened, setOpened] = useState(arrived);
  if (!opened && arrived) {
    setOpened(arrived);
  }

  const parent = useMemo<PageTitleParent>(
    () => ({
      label: t("settings.host.agentProfiles.sectionTitle"),
      accessibilityLabel: t("settings.host.agentProfiles.backToProfiles"),
      onPress: onBack,
      testID: "agent-profile-back",
    }),
    [onBack, t],
  );

  if (opened) {
    return (
      <ProfileForm
        serverId={serverId}
        opened={opened}
        parent={parent}
        onBack={onBack}
        onOpenProfile={onOpenProfile}
      />
    );
  }

  let message = t("settings.host.agentProfiles.notFound");
  if (!isAvailable) {
    message = isConnected
      ? t("settings.host.agentProfiles.unsupported")
      : t("settings.host.agentProfiles.unavailable");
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
  onBack,
  onOpenProfile,
}: {
  serverId: string;
  opened: OpenedProfile;
  parent: PageTitleParent;
  onBack: () => void;
  onOpenProfile: (profileId: string) => void;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const { mutateProfiles } = useAgentProfiles(serverId);
  const actions = useAgentProfileActions(mutateProfiles);
  const { confirmAction, leaveWithoutAsking } = useSettingsLeave();
  const isShown = useCommittedKeyGuard(serverId);
  const navigation = useNavigation();
  const profile = opened.mode === "edit" ? opened.profile : undefined;

  // A write can land after another screen opened over this page. Leaving then would close that
  // screen instead, so the page leaves when the user is back on it.
  const leaveWhenInFront = useCallback(
    (leave: () => void) => {
      if (navigation.isFocused()) {
        leaveWithoutAsking(leave);
        return;
      }
      const unsubscribe = navigation.addListener("focus", () => {
        unsubscribe();
        if (isShown()) leaveWithoutAsking(leave);
      });
    },
    [isShown, leaveWithoutAsking, navigation],
  );

  const handleSave = useCallback(
    async (value: AgentProfileValue) => {
      await mutateProfiles((current) => {
        if (!profile) return [...current, { id: generateAgentProfileId(), ...value }];
        // Removed by another client while this page was open: keep the draft and say so.
        if (!current.some((entry) => entry.id === profile.id)) {
          throw new Error(t("settings.host.agentProfiles.notFound"));
        }
        // Replaced, not merged: `value` omits cleared fields.
        return current.map((entry) =>
          entry.id === profile.id ? { id: entry.id, ...value } : entry,
        );
      });
    },
    [mutateProfiles, profile, t],
  );
  const handleSaved = useCallback(() => leaveWhenInFront(onBack), [leaveWhenInFront, onBack]);

  const { model, state, isDirty, save } = useAgentProfileFormSession({
    serverId,
    mode: opened.mode,
    profile,
    onSave: handleSave,
    onSaved: handleSaved,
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
    if (!profile) return;
    const revision = model.getState().draftRevision;
    const duplicate = async () => {
      const copyId = await actions.duplicate(profile.id);
      // Open the copy only while this page is in front and holds the draft the user agreed to drop.
      const draft = model.getState();
      if (!copyId || !isShown() || !navigation.isFocused()) return;
      if (draft.isDirty && draft.draftRevision !== revision) return;
      leaveWithoutAsking(() => onOpenProfile(copyId));
    };
    confirmAction(() => void duplicate());
  }, [
    actions,
    confirmAction,
    isShown,
    leaveWithoutAsking,
    model,
    navigation,
    onOpenProfile,
    profile,
  ]);

  const handleRemove = useCallback(() => {
    if (!profile) return;
    const remove = async () => {
      const removed = await actions.remove(profile);
      if (removed && isShown()) leaveWhenInFront(onBack);
    };
    void remove();
  }, [actions, isShown, leaveWhenInFront, onBack, profile]);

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
          inline
          label={t("settings.host.agentProfiles.profileActions", { name: title })}
          disabled={state.isSubmitting}
          testID="agent-profile-page-more"
        >
          <DropdownMenuItem leading={duplicateMenuIcon} onSelect={handleDuplicate}>
            {t("settings.host.agentProfiles.duplicate")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem destructive leading={removeMenuIcon} onSelect={handleRemove}>
            {t("settings.host.agentProfiles.remove")}
          </DropdownMenuItem>
        </SettingsRowMenu>
      ) : undefined,
    [handleDuplicate, handleRemove, profile, state.isSubmitting, t, title],
  );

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
          testID="agent-profile-save-button"
          accessibilityLabel={t("settings.host.agentProfiles.save")}
          variant="default"
          disabled={!state.canSubmit}
          loading={state.isSubmitting}
          onPress={handleSavePress}
        >
          {state.isSubmitting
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
