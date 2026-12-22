import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { normalizeNotificationPreferences } from "@getpaseo/protocol/notification-preferences";
import { SettingsCard, SettingsInfoTip, SettingsRow, SettingsSection } from "@/components/settings";
import {
  collectNotificationPlugins,
  hasConnectedHostMissingPushHidePreviews,
  hasConnectedHostMissingPushPreferences,
  setNotificationEventEnabled,
  setNotificationHidePreviews,
  setNotificationPluginMuted,
  type NotificationEventKey,
} from "@/components/settings/notifications-model";
import { Alert } from "@/components/ui/alert";
import { Switch } from "@/components/ui/switch";
import { DesktopNotificationsSection } from "@/desktop/components/desktop-notifications-section";
import { useAppSettings } from "@/hooks/use-settings";
import { useConfiguredPluginsAcrossHosts } from "@/plugins/plugin-list";
import { useInstalledPlugins } from "@/plugins/registry";
import { supportsPushNotifications } from "@/push-notifications";
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

const EVENT_KEYS: readonly NotificationEventKey[] = [
  "agentPermission",
  "agentError",
  "agentFinished",
  "terminalNeedsInput",
  "terminalFinished",
];

interface EventSwitchRowProps {
  eventKey: NotificationEventKey;
  label: string;
  description: string;
  value: boolean;
  disabled: boolean;
  onChange: (eventKey: NotificationEventKey, value: boolean) => void;
}

function EventSwitchRow({
  eventKey,
  label,
  description,
  value,
  disabled,
  onChange,
}: EventSwitchRowProps) {
  const handleChange = useCallback(
    (nextValue: boolean) => {
      onChange(eventKey, nextValue);
    },
    [eventKey, onChange],
  );

  return (
    <SettingsRow label={label} hint={description}>
      <Switch
        value={value}
        onValueChange={handleChange}
        disabled={disabled}
        accessibilityLabel={label}
        testID={`notifications-event-${eventKey}-switch`}
      />
    </SettingsRow>
  );
}

interface PluginSwitchRowProps {
  pluginId: string;
  label: string;
  muted: boolean;
  disabled: boolean;
  onToggleMuted: (pluginId: string, muted: boolean) => void;
}

function PluginSwitchRow({
  pluginId,
  label,
  muted,
  disabled,
  onToggleMuted,
}: PluginSwitchRowProps) {
  const handleChange = useCallback(
    (enabled: boolean) => {
      onToggleMuted(pluginId, !enabled);
    },
    [onToggleMuted, pluginId],
  );

  return (
    <SettingsRow label={label} hint={label !== pluginId ? pluginId : undefined}>
      <Switch
        value={!muted}
        onValueChange={handleChange}
        disabled={disabled}
        accessibilityLabel={label}
        testID={`notifications-plugin-switch-${pluginId}`}
      />
    </SettingsRow>
  );
}

export function NotificationsSection() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const preferences = settings.notifications;
  const configuredPlugins = useConfiguredPluginsAcrossHosts();
  const installedPlugins = useInstalledPlugins();
  const hosts = useHosts();
  const sessions = useSessionStore((state) => state.sessions);

  const plugins = useMemo(
    () =>
      collectNotificationPlugins({
        configuredPlugins,
        installedPlugins,
        mutedPluginIds: preferences.plugins.muted,
      }),
    [configuredPlugins, installedPlugins, preferences.plugins.muted],
  );
  const mutedPluginIds = useMemo(
    () => new Set(preferences.plugins.muted),
    [preferences.plugins.muted],
  );
  const showLegacyHostHint = useMemo(
    () => supportsPushNotifications && hasConnectedHostMissingPushPreferences(hosts, sessions),
    [hosts, sessions],
  );
  const showLegacyHidePreviewsHostHint = useMemo(
    () =>
      supportsPushNotifications &&
      preferences.enabled &&
      preferences.hidePreviews &&
      hasConnectedHostMissingPushHidePreviews(hosts, sessions),
    [hosts, preferences.enabled, preferences.hidePreviews, sessions],
  );

  const handleMasterEnabledChange = useCallback(
    (enabled: boolean) => {
      void updateSettings((current) => ({
        notifications: normalizeNotificationPreferences({
          ...current.notifications,
          enabled,
        }),
      }));
    },
    [updateSettings],
  );

  const handleHidePreviewsChange = useCallback(
    (hidePreviews: boolean) => {
      void updateSettings((current) => ({
        notifications: setNotificationHidePreviews(current.notifications, hidePreviews),
      }));
    },
    [updateSettings],
  );

  const handleEventChange = useCallback(
    (eventKey: NotificationEventKey, enabled: boolean) => {
      void updateSettings((current) => ({
        notifications: setNotificationEventEnabled(current.notifications, eventKey, enabled),
      }));
    },
    [updateSettings],
  );

  const handlePluginsEnabledChange = useCallback(
    (enabled: boolean) => {
      void updateSettings((current) => ({
        notifications: normalizeNotificationPreferences({
          ...current.notifications,
          plugins: {
            ...current.notifications.plugins,
            enabled,
          },
        }),
      }));
    },
    [updateSettings],
  );

  const handlePluginMutedChange = useCallback(
    (pluginId: string, muted: boolean) => {
      void updateSettings((current) => ({
        notifications: setNotificationPluginMuted(current.notifications, pluginId, muted),
      }));
    },
    [updateSettings],
  );

  const hidePreviewsInfoTip = useMemo(
    () => (
      <SettingsInfoTip
        title={t("settings.notifications.hidePreviews.label")}
        info={t("settings.notifications.hidePreviews.info")}
        testID="notifications-hide-previews-info"
      />
    ),
    [t],
  );
  const emptyPluginsHint = useMemo(
    () => (
      <Text style={styles.emptyHint} testID="notifications-plugins-empty">
        {t("settings.notifications.plugins.empty")}
      </Text>
    ),
    [t],
  );
  const showEmptyPluginsRow = preferences.plugins.enabled && plugins.length === 0;
  const showPluginRows = preferences.plugins.enabled && plugins.length > 0;

  return (
    <View>
      <SettingsSection
        title={t("settings.notifications.title")}
        testID="notifications-master-section"
      >
        <SettingsCard testID="notifications-master-card">
          <SettingsRow
            label={t("settings.notifications.enabled.label")}
            hint={
              preferences.enabled
                ? t("settings.notifications.enabled.description")
                : t("settings.notifications.enabled.pausedDescription")
            }
          >
            <Switch
              value={preferences.enabled}
              onValueChange={handleMasterEnabledChange}
              accessibilityLabel={t("settings.notifications.enabled.label")}
              testID="notifications-master-switch"
            />
          </SettingsRow>
          {supportsPushNotifications ? (
            <View style={!preferences.enabled ? styles.disabledCard : undefined}>
              <SettingsRow
                label={t("settings.notifications.hidePreviews.label")}
                labelAccessory={hidePreviewsInfoTip}
                hint={t("settings.notifications.hidePreviews.description")}
              >
                <Switch
                  value={preferences.hidePreviews}
                  onValueChange={handleHidePreviewsChange}
                  disabled={!preferences.enabled}
                  accessibilityLabel={t("settings.notifications.hidePreviews.label")}
                  testID="notifications-hide-previews-switch"
                />
              </SettingsRow>
            </View>
          ) : null}
        </SettingsCard>
        {showLegacyHostHint ? (
          <Alert
            size="sm"
            variant="info"
            title={t("settings.notifications.legacyHostTitle")}
            description={t("settings.notifications.legacyHostHint")}
            testID="notifications-legacy-host-alert"
          />
        ) : null}
        {!showLegacyHostHint && showLegacyHidePreviewsHostHint ? (
          <Alert
            size="sm"
            variant="info"
            title={t("settings.notifications.legacyHidePreviewsHostTitle")}
            description={t("settings.notifications.legacyHidePreviewsHostHint")}
            testID="notifications-legacy-hide-previews-host-alert"
          />
        ) : null}
      </SettingsSection>

      <SettingsSection
        title={t("settings.notifications.events.title")}
        testID="notifications-events-section"
      >
        <View style={!preferences.enabled ? styles.disabledCard : undefined}>
          <SettingsCard testID="notifications-events-card">
            {EVENT_KEYS.map((eventKey) => (
              <EventSwitchRow
                key={eventKey}
                eventKey={eventKey}
                label={t(`settings.notifications.events.${eventKey}.label`)}
                description={t(`settings.notifications.events.${eventKey}.description`)}
                value={preferences.events[eventKey]}
                disabled={!preferences.enabled}
                onChange={handleEventChange}
              />
            ))}
          </SettingsCard>
        </View>
      </SettingsSection>

      <SettingsSection
        title={t("settings.notifications.plugins.title")}
        testID="notifications-plugins-section"
      >
        <View style={!preferences.enabled ? styles.disabledCard : undefined}>
          <SettingsCard testID="notifications-plugins-card">
            <SettingsRow
              label={t("settings.notifications.plugins.enabled.label")}
              hint={t("settings.notifications.plugins.enabled.description")}
            >
              <Switch
                value={preferences.plugins.enabled}
                onValueChange={handlePluginsEnabledChange}
                disabled={!preferences.enabled}
                accessibilityLabel={t("settings.notifications.plugins.enabled.label")}
                testID="notifications-plugins-enabled-switch"
              />
            </SettingsRow>
            {showEmptyPluginsRow ? <SettingsRow hint={emptyPluginsHint} /> : null}
            {showPluginRows
              ? plugins.map((plugin) => (
                  <PluginSwitchRow
                    key={plugin.id}
                    pluginId={plugin.id}
                    label={plugin.label}
                    muted={mutedPluginIds.has(plugin.id)}
                    disabled={!preferences.enabled}
                    onToggleMuted={handlePluginMutedChange}
                  />
                ))
              : null}
          </SettingsCard>
        </View>
      </SettingsSection>

      <DesktopNotificationsSection />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  disabledCard: {
    opacity: theme.opacity[50],
  },
  emptyHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
