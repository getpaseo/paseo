import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { useFocusEffect } from "expo-router/react-navigation";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useToast } from "@/contexts/toast-context";
import {
  getDesktopHost,
  type BrowserProfileCatalogEntry,
  type DesktopBrowserPermissionGrant,
} from "@/desktop/host";
import { confirmDialog } from "@/utils/confirm-dialog";
import type { Theme } from "@/styles/theme";
import { DEFAULT_BROWSER_PROFILE_SLUG } from "../profiles";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

type PermissionLabelTranslate = (key: string) => string;

function permissionLabel(
  t: PermissionLabelTranslate,
  grant: DesktopBrowserPermissionGrant,
): string {
  if (grant.permission === "media") {
    // Show the sub-types this grant covers. An older daemon that omits
    // mediaTypes only ever persisted the legacy audio+video set.
    const mediaTypes = grant.mediaTypes ?? ["audio", "video"];
    const hasAudio = mediaTypes.includes("audio");
    const hasVideo = mediaTypes.includes("video");
    const hasScreen = mediaTypes.includes("screen");
    const parts: string[] = [];
    if (hasAudio && hasVideo) {
      parts.push(t("workspace.browser.permissions.types.microphoneAndCamera"));
    } else if (hasAudio) {
      parts.push(t("workspace.browser.permissions.types.microphone"));
    } else if (hasVideo) {
      parts.push(t("workspace.browser.permissions.types.camera"));
    }
    if (hasScreen) {
      parts.push(t("workspace.browser.permissions.types.screenSharing"));
    }
    return parts.length > 0
      ? parts.join(" + ")
      : t("workspace.browser.permissions.types.microphoneAndCamera");
  }
  if (grant.permission === "geolocation") {
    return t("workspace.browser.permissions.types.location");
  }
  if (grant.permission === "notifications") {
    return t("workspace.browser.permissions.types.notifications");
  }
  return t("workspace.browser.permissions.types.clipboard");
}

function grantKey(grant: DesktopBrowserPermissionGrant): string {
  return `${grant.partition}\n${grant.origin}\n${grant.permission}\n${grant.mediaTypes?.join("+") ?? ""}`;
}

function PermissionGrantRow({
  grant,
  index,
  loading,
  disabled,
  onRevoke,
}: {
  grant: DesktopBrowserPermissionGrant;
  index: number;
  loading: boolean;
  disabled: boolean;
  onRevoke: (grant: DesktopBrowserPermissionGrant) => Promise<void>;
}): ReactElement {
  const { t } = useTranslation();
  const handlePress = useCallback(() => {
    void onRevoke(grant);
  }, [grant, onRevoke]);

  return (
    <SettingsRow
      label={`${grant.origin} · ${permissionLabel(t, grant)}`}
      testID={`settings-browser-permission-grant-${grant.profileSlug}-${index}`}
    >
      <Button
        variant="ghost"
        size="sm"
        loading={loading}
        disabled={disabled}
        onPress={handlePress}
        testID={`settings-browser-permission-grant-revoke-${grant.profileSlug}-${index}`}
      >
        {t("settings.general.browserData.permissions.revoke")}
      </Button>
    </SettingsRow>
  );
}

function PermissionProfileGroup({
  slug,
  name,
  grants,
  busyKey,
  busy,
  onRevokeGrant,
  onRevokeProfile,
}: {
  slug: string;
  name: string;
  grants: readonly DesktopBrowserPermissionGrant[];
  busyKey: string | null;
  busy: boolean;
  onRevokeGrant: (grant: DesktopBrowserPermissionGrant) => Promise<void>;
  onRevokeProfile: (slug: string) => Promise<void>;
}): ReactElement {
  const { t } = useTranslation();
  const handleRevokeAll = useCallback(() => {
    void onRevokeProfile(slug);
  }, [onRevokeProfile, slug]);

  return (
    <View testID={`settings-browser-permission-grants-profile-${slug}`}>
      <SettingsRow
        label={name}
        hint={t("settings.general.browserData.permissions.grantCount", { count: grants.length })}
        testID={`settings-browser-permission-grants-profile-row-${slug}`}
      >
        <Button
          variant="outline"
          size="sm"
          loading={busyKey === `profile:${slug}`}
          disabled={busy}
          onPress={handleRevokeAll}
          testID={`settings-browser-permission-grants-revoke-all-${slug}`}
        >
          {t("settings.general.browserData.permissions.revokeAll")}
        </Button>
      </SettingsRow>
      {grants.map((grant, index) => (
        <PermissionGrantRow
          key={grantKey(grant)}
          grant={grant}
          index={index}
          loading={busyKey === grantKey(grant)}
          disabled={busy}
          onRevoke={onRevokeGrant}
        />
      ))}
    </View>
  );
}

/**
 * Saved per-origin browser permissions, grouped by the profile that holds
 * them. Revoking here removes the grant in main, so the next request from
 * that origin prompts again.
 */
export function BrowserPermissionGrantsSection({
  profiles,
}: {
  profiles: readonly BrowserProfileCatalogEntry[];
}): ReactElement {
  const { t } = useTranslation();
  const toast = useToast();
  const [grants, setGrants] = useState<DesktopBrowserPermissionGrant[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const loadGrants = useCallback(async () => {
    const listPermissionGrants = getDesktopHost()?.browser?.listPermissionGrants;
    if (typeof listPermissionGrants !== "function") {
      setLoadFailed(true);
      setLoading(false);
      return;
    }
    try {
      const loaded = await listPermissionGrants();
      setGrants(Array.isArray(loaded) ? loaded : []);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadGrants();
  }, [loadGrants]);

  // Grants can change while Settings is unfocused (a prompt in the browser
  // pane persists a new grant); reload on refocus so the list is not stale.
  useFocusEffect(
    useCallback(() => {
      void loadGrants();
      return undefined;
    }, [loadGrants]),
  );

  const handleRetry = useCallback(() => {
    setLoading(true);
    void loadGrants();
  }, [loadGrants]);

  const profileName = useCallback(
    (slug: string) => {
      if (slug === DEFAULT_BROWSER_PROFILE_SLUG) {
        return t("workspace.browser.profiles.default");
      }
      return profiles.find((profile) => profile.slug === slug)?.name ?? slug;
    },
    [profiles, t],
  );

  const grantsByProfile = useMemo(() => {
    const grouped = new Map<string, DesktopBrowserPermissionGrant[]>();
    for (const grant of grants) {
      const group = grouped.get(grant.profileSlug) ?? [];
      group.push(grant);
      grouped.set(grant.profileSlug, group);
    }
    return [...grouped.entries()].sort(([a], [b]) => {
      if (a === DEFAULT_BROWSER_PROFILE_SLUG) return -1;
      if (b === DEFAULT_BROWSER_PROFILE_SLUG) return 1;
      return a.localeCompare(b);
    });
  }, [grants]);

  const busy = busyKey !== null;

  const handleRevokeGrant = useCallback(
    async (grant: DesktopBrowserPermissionGrant) => {
      if (busy) {
        return;
      }
      const revokePermissionGrant = getDesktopHost()?.browser?.revokePermissionGrant;
      if (typeof revokePermissionGrant !== "function") {
        toast.error(t("settings.general.browserData.permissions.revokeFailed"));
        return;
      }
      setBusyKey(grantKey(grant));
      try {
        const revoked = await revokePermissionGrant({
          partition: grant.partition,
          origin: grant.origin,
          permission: grant.permission,
          ...(grant.mediaTypes ? { mediaTypes: grant.mediaTypes } : {}),
        });
        if (!revoked) {
          throw new Error("revoke refused");
        }
        setGrants((current) => current.filter((entry) => grantKey(entry) !== grantKey(grant)));
        toast.show(t("settings.general.browserData.permissions.revoked"), {
          variant: "success",
        });
      } catch {
        toast.error(t("settings.general.browserData.permissions.revokeFailed"));
        void loadGrants();
      } finally {
        setBusyKey(null);
      }
    },
    [busy, loadGrants, t, toast],
  );

  const handleRevokeProfileGrants = useCallback(
    async (slug: string) => {
      if (busy) {
        return;
      }
      const name = profileName(slug);
      const confirmed = await confirmDialog({
        title: t("settings.general.browserData.permissions.confirmRevokeAllTitle", { name }),
        message: t("settings.general.browserData.permissions.confirmRevokeAllMessage", { name }),
        confirmLabel: t("settings.general.browserData.permissions.revokeAll"),
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      });
      if (!confirmed) {
        return;
      }
      const revokePermissionGrantsForProfile =
        getDesktopHost()?.browser?.revokePermissionGrantsForProfile;
      if (typeof revokePermissionGrantsForProfile !== "function") {
        toast.error(t("settings.general.browserData.permissions.revokeFailed"));
        return;
      }
      setBusyKey(`profile:${slug}`);
      try {
        const count = await revokePermissionGrantsForProfile({ slug });
        if (count === 0) {
          // Nothing was revoked (persist failed in main): do not claim
          // success; reload so the list matches main's actual grants.
          toast.error(t("settings.general.browserData.permissions.revokeFailed"));
          void loadGrants();
          return;
        }
        setGrants((current) => current.filter((grant) => grant.profileSlug !== slug));
        toast.show(t("settings.general.browserData.permissions.revokedAll", { name }), {
          variant: "success",
        });
      } catch {
        toast.error(t("settings.general.browserData.permissions.revokeFailed"));
        void loadGrants();
      } finally {
        setBusyKey(null);
      }
    },
    [busy, loadGrants, profileName, t, toast],
  );

  let body: ReactElement;
  if (loading) {
    body = (
      <SettingsRow
        label={t("settings.general.browserData.permissions.title")}
        testID="settings-browser-permission-grants-loading"
      >
        <View style={styles.busyHint}>
          <ThemedLoadingSpinner size={14} uniProps={mutedIconMapping} />
        </View>
      </SettingsRow>
    );
  } else if (loadFailed) {
    body = (
      <SettingsRow
        label={t("settings.general.browserData.permissions.loadFailed")}
        testID="settings-browser-permission-grants-error"
      >
        <Button
          variant="outline"
          size="sm"
          onPress={handleRetry}
          testID="settings-browser-permission-grants-retry"
        >
          {t("common.actions.retry")}
        </Button>
      </SettingsRow>
    );
  } else if (grantsByProfile.length === 0) {
    body = (
      <SettingsRow
        label={t("settings.general.browserData.permissions.empty")}
        testID="settings-browser-permission-grants-empty"
      />
    );
  } else {
    body = (
      <>
        {grantsByProfile.map(([slug, profileGrants]) => (
          <PermissionProfileGroup
            key={slug}
            slug={slug}
            name={profileName(slug)}
            grants={profileGrants}
            busyKey={busyKey}
            busy={busy}
            onRevokeGrant={handleRevokeGrant}
            onRevokeProfile={handleRevokeProfileGrants}
          />
        ))}
      </>
    );
  }

  return (
    <SettingsSection
      title={t("settings.general.browserData.permissions.title")}
      info={t("settings.general.browserData.permissions.description")}
    >
      <SettingsCard testID="settings-browser-permission-grants-card">{body}</SettingsCard>
    </SettingsSection>
  );
}

const styles = StyleSheet.create((theme) => ({
  busyHint: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
}));
