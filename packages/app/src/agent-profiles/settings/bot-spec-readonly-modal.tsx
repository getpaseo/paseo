import { useCallback, useMemo, type ReactElement, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import Lock from "lucide-react-native/icons/lock";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import {
  AdaptiveModalSheet,
  SheetHeaderSubtitle,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { AgentProfileGlyph } from "../internal/agent-profile-glyph";
import { BotWorkshopActions } from "./bot-workshop-actions";

const ThemedLock = withUnistyles(Lock);
const mutedIconColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export interface BotSpecReadOnlyModalProps {
  visible: boolean;
  profile: AgentProfile | null;
  onClose: () => void;
  /** Shown as the primary action when the caller can open a chat with the Bot. */
  onStartChat?: () => void;
  serverId?: string;
  onRestored?: (bot: AgentProfile) => void | Promise<void>;
}

function SpecRow({ label, children }: { label: string; children: ReactNode }): ReactElement {
  return (
    <View style={styles.row}>
      <Text style={styles.rowLabel}>{label}</Text>
      {children}
    </View>
  );
}

function SpecText({
  label,
  value,
  testID,
}: {
  label: string;
  value: string;
  testID: string;
}): ReactElement {
  return (
    <SpecRow label={label}>
      <Text style={styles.bodyText} selectable testID={testID}>
        {value}
      </Text>
    </SpecRow>
  );
}

function providerLabel(profile: AgentProfile): string {
  const provider = profile.provider.trim();
  const model = profile.model?.trim() ?? "";
  if (!model) {
    return provider;
  }
  return `${provider} · ${model}`;
}

/**
 * The read-only spec of a locked Bot (Bot Builder). Locked definitions cannot be edited
 * or removed, so the editor is replaced by this sheet: everything the Bot was defined
 * with, without any control that would save it.
 */
export function BotSpecReadOnlyModal({
  visible,
  profile,
  onClose,
  onStartChat,
  serverId,
  onRestored,
}: BotSpecReadOnlyModalProps): ReactElement | null {
  const handleStartChat = useCallback(() => {
    onStartChat?.();
  }, [onStartChat]);

  if (!profile) {
    return null;
  }

  return (
    <BotSpecSheet
      profile={profile}
      visible={visible}
      onClose={onClose}
      onStartChat={onStartChat}
      serverId={serverId}
      onRestored={onRestored}
      handleStartChat={handleStartChat}
    />
  );
}

function BotSpecSheet({
  visible,
  profile,
  onClose,
  onStartChat,
  serverId,
  onRestored,
  handleStartChat,
}: BotSpecReadOnlyModalProps & {
  profile: AgentProfile;
  handleStartChat: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const handleClose = useCallback(() => onClose(), [onClose]);
  const skillNames = (profile.skills ?? []).filter((skill) => skill.trim().length > 0);
  const toolGroupLabels = (profile.toolGroups ?? [])
    .map((group) => t(`settings.host.agentProfiles.toolGroupNames.${group}`))
    .join(", ");
  const emptyText = t("settings.host.agentProfiles.noRoutingNote");
  const header = useMemo<SheetHeader>(
    () => ({
      title: profile.name,
      subtitle: <SheetHeaderSubtitle text={t("settings.host.agentProfiles.viewSpec")} />,
    }),
    [profile.name, t],
  );
  const footer = useMemo(
    () => (
      <View style={styles.footer}>
        <Button variant="secondary" onPress={handleClose} testID="bot-spec-close-button">
          {t("common.actions.close")}
        </Button>
        {onStartChat ? (
          <Button variant="default" onPress={handleStartChat} testID="bot-spec-start-chat-button">
            {t("settings.host.agentProfiles.startChat")}
          </Button>
        ) : null}
      </View>
    ),
    [handleClose, handleStartChat, onStartChat, t],
  );

  return (
    <AdaptiveModalSheet
      visible={visible}
      header={header}
      footer={footer}
      onClose={handleClose}
      desktopMaxWidth={520}
      testID="bot-spec-readonly-modal"
    >
      <View style={styles.body}>
        {serverId ? (
          <BotWorkshopActions serverId={serverId} bot={profile} onRestored={onRestored} />
        ) : null}
        <View style={styles.identityRow}>
          <View style={styles.iconTile}>
            <AgentProfileGlyph
              icon={profile.icon}
              color={profile.color}
              provider={profile.provider}
              size={ICON_SIZE.md}
            />
          </View>
          <View style={styles.identityText}>
            <Text style={styles.nameText} testID="bot-spec-name">
              {profile.name}
            </Text>
            {profile.notes ? <Text style={styles.mutedText}>{profile.notes}</Text> : null}
          </View>
        </View>

        <View style={styles.notice} testID="bot-spec-locked-notice">
          <ThemedLock size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
          <Text style={styles.noticeText}>
            {t("settings.host.agentProfiles.lockedReadonlyNotice")}
          </Text>
        </View>

        <SpecRow label={t("settings.host.agentProfiles.providerLabel")}>
          <Text style={styles.bodyText}>{providerLabel(profile)}</Text>
        </SpecRow>
        <SpecRow label={t("settings.host.agentProfiles.toolGroupsLabel")}>
          <Text style={styles.bodyText}>{toolGroupLabels}</Text>
        </SpecRow>
        <SpecRow label={t("settings.host.agentProfiles.skillsLabel")}>
          <Text style={styles.bodyText}>
            {skillNames.length > 0 ? skillNames.join(", ") : emptyText}
          </Text>
        </SpecRow>
        <SpecText
          label={t("settings.host.agentProfiles.placeholderLabel")}
          value={profile.placeholder?.trim() || emptyText}
          testID="bot-spec-placeholder"
        />
        <SpecText
          label={t("settings.host.agentProfiles.notesLabel")}
          value={profile.notes?.trim() || emptyText}
          testID="bot-spec-notes"
        />
        <SpecText
          label={t("settings.host.agentProfiles.systemPromptLabel")}
          value={profile.systemPrompt?.trim() || emptyText}
          testID="bot-spec-system-prompt"
        />
        <SpecText
          label={t("settings.host.agentProfiles.skillInstructionsLabel")}
          value={profile.skillInstructions?.trim() || emptyText}
          testID="bot-spec-skill-instructions"
        />
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: {
    gap: theme.spacing[4],
    paddingVertical: theme.spacing[4],
  },
  identityRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  iconTile: {
    width: theme.spacing[8],
    height: theme.spacing[8],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
  },
  identityText: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[0.5],
  },
  nameText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.medium,
  },
  mutedText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  notice: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  noticeText: {
    flex: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  row: {
    gap: theme.spacing[1],
  },
  rowLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  bodyText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  footer: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
}));
