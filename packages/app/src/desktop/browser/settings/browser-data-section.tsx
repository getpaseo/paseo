import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Text, View } from "react-native";
import MoreVertical from "lucide-react-native/icons/ellipsis-vertical";
import Pencil from "lucide-react-native/icons/pencil";
import RotateCcw from "lucide-react-native/icons/rotate-ccw";
import Trash2 from "lucide-react-native/icons/trash";
import UserRound from "lucide-react-native/icons/user-round";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsAddRow, SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { Switch } from "@/components/ui/switch";
import { IdentityIconBadge } from "@/components/ui/identity-icon-badge";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useToast } from "@/contexts/toast-context";
import {
  getDesktopHost,
  type BrowserProfileCatalogEntry,
  type BrowserProfileColor,
  type BrowserProfileMutationError,
  type DesktopBrowserDownloadSettings,
} from "@/desktop/host";
import { removeResidentBrowserWebview } from "@/desktop/browser/resident-webviews";
import { useBrowserStore } from "@/desktop/browser/store";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { confirmDialog } from "@/utils/confirm-dialog";
import { WorkspaceLabelSwatchRow } from "@/workspace-labels/swatch";
import {
  DEFAULT_BROWSER_PROFILE_SLUG,
  pickNextBrowserProfileColor,
  useBrowserProfileCatalog,
} from "../profiles";

const ThemedMoreVertical = withUnistyles(MoreVertical);
const ThemedPencil = withUnistyles(Pencil);
const ThemedRotateCcw = withUnistyles(RotateCcw);
const ThemedTrash2 = withUnistyles(Trash2);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const destructiveIconMapping = (theme: Theme) => ({ color: theme.colors.destructive });

const EDIT_LEADING = <ThemedPencil size={14} uniProps={mutedIconMapping} />;
const CLEAR_LEADING = <ThemedRotateCcw size={14} uniProps={mutedIconMapping} />;
const REMOVE_LEADING = <ThemedTrash2 size={14} uniProps={destructiveIconMapping} />;

const mutationErrorKeys = {
  duplicate: "workspace.browser.profiles.duplicateName",
  reserved: "workspace.browser.profiles.reservedName",
  invalid: "workspace.browser.profiles.invalidName",
  not_found: "workspace.browser.profiles.notFound",
  io: "workspace.browser.profiles.saveFailed",
} as const satisfies Record<BrowserProfileMutationError, string>;

type EditorTarget =
  | { kind: "create"; defaultColor: BrowserProfileColor }
  | { kind: "rename"; profile: BrowserProfileCatalogEntry };

async function closeBrowserTabsForProfile(slug: string): Promise<void> {
  const browsers = Object.values(useBrowserStore.getState().browsersById).filter(
    (record) => record.profileSlug === slug,
  );
  if (browsers.length === 0) return;
  const browserIds = new Set(browsers.map((record) => record.browserId));
  const layoutStore = useWorkspaceLayoutStore.getState();
  for (const [workspaceKey, layout] of Object.entries(layoutStore.layoutByWorkspace)) {
    if (!layout) continue;
    for (const tab of collectAllTabs(layout.root)) {
      if (tab.target.kind === "browser" && browserIds.has(tab.target.browserId)) {
        layoutStore.closeTab(workspaceKey, tab.tabId);
      }
    }
  }
  const unregister = getDesktopHost()?.browser?.unregisterWorkspaceBrowser;
  for (const browserId of browserIds) {
    useBrowserStore.getState().removeBrowser(browserId);
    removeResidentBrowserWebview(browserId);
    await unregister?.(browserId).catch(() => undefined);
  }
}

function BrowserProfileEditorModal({
  target,
  onClose,
  onSaved,
}: {
  target: EditorTarget | null;
  onClose: () => void;
  onSaved: () => void;
}): ReactElement | null {
  const { t } = useTranslation();
  const initialName = target?.kind === "rename" ? target.profile.name : "";
  const initialColor =
    target?.kind === "rename" ? target.profile.color : (target?.defaultColor ?? "violet");
  let resetKey = "closed";
  if (target?.kind === "rename") {
    resetKey = `rename:${target.profile.slug}:${target.profile.name}`;
  } else if (target?.kind === "create") {
    resetKey = `create:${target.defaultColor}`;
  }

  const [name, setName] = useState(initialName);
  const [color, setColor] = useState<BrowserProfileColor>(initialColor);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) return;
    setName(target.kind === "rename" ? target.profile.name : "");
    setColor(target.kind === "rename" ? target.profile.color : target.defaultColor);
    setPending(false);
    setError(null);
  }, [target]);

  const trimmed = name.trim();
  const dirty =
    target?.kind === "rename"
      ? trimmed !== target.profile.name || color !== target.profile.color
      : trimmed.length > 0;

  const handleChangeName = useCallback((value: string) => {
    setName(value);
    setError(null);
  }, []);

  const handleCancel = useCallback(() => {
    if (pending) return;
    onClose();
  }, [onClose, pending]);

  const handleSubmit = useCallback(async () => {
    if (!target || !trimmed || pending || !dirty) return;
    const browser = getDesktopHost()?.browser;
    setPending(true);
    setError(null);
    try {
      const result =
        target.kind === "create"
          ? await browser?.createProfile?.({ name: trimmed, color })
          : await browser?.renameProfile?.({
              slug: target.profile.slug,
              name: trimmed,
              color,
            });
      if (!result?.ok) {
        setError(t(mutationErrorKeys[result?.code ?? "io"]));
        return;
      }
      onSaved();
      onClose();
    } catch {
      setError(t("workspace.browser.profiles.saveFailed"));
    } finally {
      setPending(false);
    }
  }, [color, dirty, onClose, onSaved, pending, t, target, trimmed]);

  const handleSubmitVoid = useCallback(() => {
    void handleSubmit();
  }, [handleSubmit]);

  const header = useMemo<SheetHeader>(
    () => ({
      title:
        target?.kind === "rename"
          ? t("settings.general.browserData.editProfileTitle")
          : t("workspace.browser.profiles.newProfile"),
    }),
    [t, target?.kind],
  );

  const footer = useMemo(
    () => (
      <View style={styles.modalFooter}>
        <Button
          variant="secondary"
          disabled={pending}
          onPress={handleCancel}
          testID="settings-browser-profile-modal-cancel"
        >
          {t("common.actions.cancel")}
        </Button>
        <Button
          variant="default"
          disabled={pending || !trimmed || !dirty}
          loading={pending}
          onPress={handleSubmitVoid}
          testID="settings-browser-profile-modal-submit"
        >
          {target?.kind === "rename"
            ? t("common.actions.save")
            : t("workspace.browser.profiles.create")}
        </Button>
      </View>
    ),
    [dirty, handleCancel, handleSubmitVoid, pending, t, target?.kind, trimmed],
  );

  return (
    <AdaptiveModalSheet
      visible={target !== null}
      onClose={handleCancel}
      header={header}
      footer={footer}
      testID="settings-browser-profile-modal"
    >
      <View style={styles.modalBody}>
        <Field
          label={t("settings.general.browserData.nameLabel")}
          error={error}
          testID="settings-browser-profile-name-field"
        >
          <FormTextInput
            initialValue={initialName}
            resetKey={resetKey}
            onChangeText={handleChangeName}
            onSubmitEditing={handleSubmitVoid}
            placeholder={t("workspace.browser.profiles.namePlaceholder")}
            editable={!pending}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={80}
            accessibilityLabel={t("settings.general.browserData.nameLabel")}
            testID="settings-browser-profile-name-input"
          />
        </Field>
        <Field label={t("settings.general.browserData.colorLabel")}>
          <WorkspaceLabelSwatchRow
            value={color}
            onChange={setColor}
            disabled={pending}
            testID="settings-browser-profile-color-swatches"
          />
        </Field>
      </View>
    </AdaptiveModalSheet>
  );
}

function CustomProfileRow({
  profile,
  openTabCount,
  clearing,
  disabled,
  onClear,
  onRename,
  onRemove,
}: {
  profile: BrowserProfileCatalogEntry;
  openTabCount: number;
  clearing: boolean;
  disabled: boolean;
  onClear: (profile: BrowserProfileCatalogEntry) => void;
  onRename: (profile: BrowserProfileCatalogEntry) => void;
  onRemove: (profile: BrowserProfileCatalogEntry) => void;
}): ReactElement {
  const { t } = useTranslation();
  const handleClear = useCallback(() => onClear(profile), [onClear, profile]);
  const handleRename = useCallback(() => onRename(profile), [onRename, profile]);
  const handleRemove = useCallback(() => onRemove(profile), [onRemove, profile]);

  const leading = useMemo(
    () => (
      <View style={styles.leadingSlot}>
        <IdentityIconBadge icon={UserRound} color={profile.color} size="md" />
      </View>
    ),
    [profile.color],
  );

  const kebabTriggerStyle = useCallback(
    ({ hovered, pressed }: { hovered?: boolean; pressed?: boolean }) => [
      styles.kebabTrigger,
      (hovered || pressed) && styles.kebabTriggerActive,
    ],
    [],
  );

  let hint: string | ReactElement | undefined;
  if (clearing) {
    hint = (
      <View style={styles.busyHint}>
        <ThemedLoadingSpinner size={14} uniProps={mutedIconMapping} />
        <Text style={styles.busyHintText}>{t("settings.general.browserData.clearing")}</Text>
      </View>
    );
  } else if (openTabCount > 0) {
    hint = t("settings.general.browserData.openTabs", { count: openTabCount });
  }

  return (
    <SettingsRow
      leading={leading}
      label={profile.name}
      hint={hint}
      testID={`settings-browser-profile-row-${profile.slug}`}
    >
      <DropdownMenu>
        <DropdownMenuTrigger
          accessibilityLabel={t("settings.general.browserData.profileActions", {
            name: profile.name,
          })}
          disabled={disabled}
          style={kebabTriggerStyle}
          testID={`settings-browser-profile-menu-${profile.slug}`}
        >
          <ThemedMoreVertical size={14} uniProps={mutedIconMapping} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            leading={EDIT_LEADING}
            onSelect={handleRename}
            testID={`settings-browser-profile-rename-${profile.slug}`}
          >
            {t("settings.general.browserData.edit")}
          </DropdownMenuItem>
          <DropdownMenuItem
            leading={CLEAR_LEADING}
            onSelect={handleClear}
            testID={`settings-browser-profile-clear-${profile.slug}`}
          >
            {t("settings.general.browserData.clearData")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            leading={REMOVE_LEADING}
            destructive
            onSelect={handleRemove}
            testID={`settings-browser-profile-remove-${profile.slug}`}
          >
            {t("settings.general.browserData.remove")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SettingsRow>
  );
}

export function BrowserDataSection() {
  const { t } = useTranslation();
  const toast = useToast();
  const catalog = useBrowserProfileCatalog();
  const profiles = useMemo(() => catalog.data ?? [], [catalog.data]);
  const browsersById = useBrowserStore((state) => state.browsersById);
  const actionInFlightRef = useRef(false);
  const [clearingSlug, setClearingSlug] = useState<string | null>(null);
  const [removingSlug, setRemovingSlug] = useState<string | null>(null);
  const [editorTarget, setEditorTarget] = useState<EditorTarget | null>(null);
  const [downloadSettings, setDownloadSettings] = useState<DesktopBrowserDownloadSettings | null>(
    null,
  );
  const [downloadSettingsPending, setDownloadSettingsPending] = useState(false);
  const [downloadSettingsError, setDownloadSettingsError] = useState<string | null>(null);

  const refreshDownloadSettings = useCallback(async () => {
    try {
      const next = await getDesktopHost()?.browser?.getDownloadSettings?.();
      if (next) {
        setDownloadSettings(next);
      }
    } catch {
      setDownloadSettingsError(t("workspace.browser.downloads.saveFailed"));
    }
  }, [t]);

  useEffect(() => {
    void refreshDownloadSettings();
  }, [refreshDownloadSettings]);

  const handlePickDownloadFolder = useCallback(async () => {
    if (downloadSettingsPending) return;
    setDownloadSettingsPending(true);
    setDownloadSettingsError(null);
    try {
      const result = await getDesktopHost()?.browser?.pickDownloadFolder?.();
      if (result && !result.ok && result.code === "invalid_folder") {
        setDownloadSettingsError(t("workspace.browser.downloads.folderInvalid"));
      } else if (result && !result.ok && result.code !== "cancelled") {
        setDownloadSettingsError(t("workspace.browser.downloads.saveFailed"));
      }
      await refreshDownloadSettings();
    } catch {
      setDownloadSettingsError(t("workspace.browser.downloads.saveFailed"));
    } finally {
      setDownloadSettingsPending(false);
    }
  }, [downloadSettingsPending, refreshDownloadSettings, t]);

  const handleResetDownloadFolder = useCallback(async () => {
    if (downloadSettingsPending || !downloadSettings) return;
    setDownloadSettingsPending(true);
    setDownloadSettingsError(null);
    try {
      const result = await getDesktopHost()?.browser?.setDownloadSettings?.({
        folderPath: null,
        askWhere: downloadSettings.askWhere,
      });
      if (!result?.ok) {
        setDownloadSettingsError(t("workspace.browser.downloads.saveFailed"));
      }
      await refreshDownloadSettings();
    } catch {
      setDownloadSettingsError(t("workspace.browser.downloads.saveFailed"));
    } finally {
      setDownloadSettingsPending(false);
    }
  }, [downloadSettings, downloadSettingsPending, refreshDownloadSettings, t]);

  const handleToggleAskWhere = useCallback(
    async (askWhere: boolean) => {
      if (downloadSettingsPending || !downloadSettings) return;
      setDownloadSettingsPending(true);
      setDownloadSettingsError(null);
      try {
        const result = await getDesktopHost()?.browser?.setDownloadSettings?.({
          folderPath: downloadSettings.folderPath,
          askWhere,
        });
        if (!result?.ok) {
          setDownloadSettingsError(t("workspace.browser.downloads.saveFailed"));
        }
        await refreshDownloadSettings();
      } catch {
        setDownloadSettingsError(t("workspace.browser.downloads.saveFailed"));
      } finally {
        setDownloadSettingsPending(false);
      }
    },
    [downloadSettings, downloadSettingsPending, refreshDownloadSettings, t],
  );

  const openTabCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const record of Object.values(browsersById)) {
      const slug = record.profileSlug || DEFAULT_BROWSER_PROFILE_SLUG;
      counts.set(slug, (counts.get(slug) ?? 0) + 1);
    }
    return counts;
  }, [browsersById]);

  const busy = clearingSlug !== null || removingSlug !== null;
  const refetchProfiles = catalog.refetch;
  const refreshProfiles = useCallback(() => {
    void refetchProfiles();
  }, [refetchProfiles]);

  const handleClearProfile = useCallback(
    async (slug: string, name: string) => {
      if (actionInFlightRef.current) return;
      actionInFlightRef.current = true;
      setClearingSlug(slug);
      try {
        const isDefault = slug === DEFAULT_BROWSER_PROFILE_SLUG;
        const confirmed = await confirmDialog({
          title: isDefault
            ? t("settings.general.browserData.confirmTitle")
            : t("settings.general.browserData.confirmProfileClearTitle", { name }),
          message: isDefault
            ? t("settings.general.browserData.confirmMessage")
            : t("settings.general.browserData.confirmProfileClearMessage", { name }),
          confirmLabel: t("settings.general.browserData.clearData"),
          cancelLabel: t("common.actions.cancel"),
          destructive: true,
        });
        if (!confirmed) return;

        const clearProfile = getDesktopHost()?.browser?.clearProfile;
        if (!clearProfile) {
          throw new Error("Electron browser profile bridge is unavailable");
        }
        const hostServerIds = isDefault
          ? getHostRuntimeStore()
              .getHosts()
              .map((host) => host.serverId)
          : undefined;
        await clearProfile({
          slug,
          ...(isDefault
            ? {
                legacyBrowserIds: Object.keys(useBrowserStore.getState().browsersById),
                hostServerIds,
              }
            : {}),
        });
        toast.show(t("settings.general.browserData.success"), { variant: "success" });
      } catch {
        toast.error(t("settings.general.browserData.error"));
      } finally {
        actionInFlightRef.current = false;
        setClearingSlug(null);
      }
    },
    [t, toast],
  );

  const handleClearDefault = useCallback(() => {
    void handleClearProfile(DEFAULT_BROWSER_PROFILE_SLUG, t("workspace.browser.profiles.default"));
  }, [handleClearProfile, t]);

  const handleClearCustom = useCallback(
    (profile: BrowserProfileCatalogEntry) => {
      void handleClearProfile(profile.slug, profile.name);
    },
    [handleClearProfile],
  );

  const handleRenameCustom = useCallback((profile: BrowserProfileCatalogEntry) => {
    setEditorTarget({ kind: "rename", profile });
  }, []);

  const handleRemoveCustom = useCallback(
    async (profile: BrowserProfileCatalogEntry) => {
      if (actionInFlightRef.current) return;
      actionInFlightRef.current = true;
      setRemovingSlug(profile.slug);
      try {
        const openTabs = openTabCounts.get(profile.slug) ?? 0;
        const confirmed = await confirmDialog({
          title: t("settings.general.browserData.confirmRemoveTitle", { name: profile.name }),
          message:
            openTabs > 0
              ? t("settings.general.browserData.confirmRemoveWithTabsMessage", {
                  count: openTabs,
                })
              : t("settings.general.browserData.confirmRemoveMessage"),
          confirmLabel: t("settings.general.browserData.remove"),
          cancelLabel: t("common.actions.cancel"),
          destructive: true,
        });
        if (!confirmed) return;

        const removeProfile = getDesktopHost()?.browser?.removeProfile;
        if (!removeProfile) {
          throw new Error("Electron browser profile bridge is unavailable");
        }
        await closeBrowserTabsForProfile(profile.slug);
        const result = await removeProfile({ slug: profile.slug });
        if (!result.ok) {
          throw new Error(result.code);
        }
        refreshProfiles();
        toast.show(t("settings.general.browserData.removeSuccess", { name: profile.name }), {
          variant: "success",
        });
      } catch {
        toast.error(t("settings.general.browserData.removeError"));
      } finally {
        actionInFlightRef.current = false;
        setRemovingSlug(null);
      }
    },
    [openTabCounts, refreshProfiles, t, toast],
  );

  const handleOpenCreate = useCallback(() => {
    setEditorTarget({ kind: "create", defaultColor: pickNextBrowserProfileColor(profiles) });
  }, [profiles]);

  const handleCloseEditor = useCallback(() => {
    setEditorTarget(null);
  }, []);

  const defaultLeading = useMemo(
    () => (
      <View style={styles.leadingSlot}>
        <IdentityIconBadge icon={UserRound} color={null} size="md" />
      </View>
    ),
    [],
  );

  const defaultOpenTabs = openTabCounts.get(DEFAULT_BROWSER_PROFILE_SLUG) ?? 0;
  const defaultHint =
    defaultOpenTabs > 0
      ? t("settings.general.browserData.defaultWithTabsHint", { count: defaultOpenTabs })
      : t("settings.general.browserData.defaultHint");

  return (
    <>
      <SettingsSection
        title={t("settings.general.browserData.profilesTitle")}
        info={t("settings.general.browserData.description")}
      >
        <SettingsCard testID="settings-browser-profiles-card">
          <SettingsRow
            leading={defaultLeading}
            label={t("workspace.browser.profiles.default")}
            hint={defaultHint}
            testID="settings-browser-profile-row-default"
          >
            <Button
              variant="outline"
              loading={clearingSlug === DEFAULT_BROWSER_PROFILE_SLUG}
              disabled={busy}
              onPress={handleClearDefault}
              testID="settings-browser-profile-clear-default"
            >
              {clearingSlug === DEFAULT_BROWSER_PROFILE_SLUG
                ? t("settings.general.browserData.clearing")
                : t("settings.general.browserData.clearData")}
            </Button>
          </SettingsRow>
          {profiles.map((profile) => (
            <CustomProfileRow
              key={profile.slug}
              profile={profile}
              openTabCount={openTabCounts.get(profile.slug) ?? 0}
              clearing={clearingSlug === profile.slug}
              disabled={busy}
              onClear={handleClearCustom}
              onRename={handleRenameCustom}
              onRemove={handleRemoveCustom}
            />
          ))}
          <SettingsAddRow
            label={t("workspace.browser.profiles.newProfile")}
            onPress={handleOpenCreate}
            testID="settings-browser-profile-add"
          />
        </SettingsCard>
      </SettingsSection>
      {downloadSettings ? (
        <SettingsSection title={t("workspace.browser.downloads.title")}>
          <SettingsCard testID="settings-browser-downloads-card">
            <SettingsRow
              label={t("workspace.browser.downloads.folderLabel")}
              hint={
                downloadSettings.folderPath ??
                `${t("workspace.browser.downloads.folderDefault")} — ${downloadSettings.defaultFolderPath}`
              }
              testID="settings-browser-download-folder-row"
            >
              <View style={styles.downloadFolderActions}>
                <Button
                  variant="outline"
                  size="sm"
                  loading={downloadSettingsPending}
                  disabled={downloadSettingsPending}
                  onPress={handlePickDownloadFolder}
                  testID="settings-browser-download-folder-choose"
                >
                  {t("workspace.browser.downloads.chooseFolder")}
                </Button>
                {downloadSettings.folderPath ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={downloadSettingsPending}
                    onPress={handleResetDownloadFolder}
                    testID="settings-browser-download-folder-reset"
                  >
                    {t("workspace.browser.downloads.resetFolder")}
                  </Button>
                ) : null}
              </View>
            </SettingsRow>
            <SettingsRow
              label={t("workspace.browser.downloads.askWhereLabel")}
              testID="settings-browser-download-ask-where-row"
            >
              <Switch
                value={downloadSettings.askWhere}
                disabled={downloadSettingsPending}
                onValueChange={handleToggleAskWhere}
                accessibilityLabel={t("workspace.browser.downloads.askWhereLabel")}
                testID="settings-browser-download-ask-where-switch"
              />
            </SettingsRow>
            {downloadSettingsError ? (
              <SettingsRow testID="settings-browser-download-error-row">
                <Text style={styles.downloadErrorText}>{downloadSettingsError}</Text>
              </SettingsRow>
            ) : null}
          </SettingsCard>
        </SettingsSection>
      ) : null}
      <BrowserProfileEditorModal
        target={editorTarget}
        onClose={handleCloseEditor}
        onSaved={refreshProfiles}
      />
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Hold the 20px leading rail of SettingsAddRow so the 24px badge centers on the plus glyph
  // and every row label in the card starts on one vertical line.
  leadingSlot: {
    width: ICON_SIZE.lg,
    alignItems: "center",
    justifyContent: "center",
  },
  kebabTrigger: {
    width: 28,
    height: 28,
    // Optical: align the kebab dots' right edge with the trailing rail of the card,
    // letting the 28px hover target overhang outward rather than pushing the glyph inward.
    marginRight: -theme.spacing[1.5],
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  kebabTriggerActive: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  busyHint: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    marginTop: theme.spacing[1],
  },
  busyHintText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  downloadFolderActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  downloadErrorText: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.sm,
  },
  modalBody: {
    gap: theme.spacing[4],
  },
  modalFooter: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
}));
