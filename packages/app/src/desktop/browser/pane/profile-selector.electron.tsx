import { useCallback, useMemo, useState, type ReactElement } from "react";
import { Text, View, type StyleProp, type ViewStyle } from "react-native";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import Plus from "lucide-react-native/icons/plus";
import UserRound from "lucide-react-native/icons/user-round";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  type MenuPageDefinition,
} from "@/components/ui/dropdown-menu";
import {
  MenuHint,
  MenuSeparator,
  MenuTextField,
  menuRowContentInset,
  useMenuContext,
} from "@/components/ui/menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { extraMutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { IdentityIconBadge } from "@/components/ui/identity-icon-badge";
import {
  getDesktopHost,
  type BrowserProfileCatalogEntry,
  type BrowserProfileColor,
  type BrowserProfileEntry,
  type BrowserProfileMutationError,
} from "@/desktop/host";
import type { Theme } from "@/styles/theme";
import { WorkspaceLabelSwatchRow } from "@/workspace-labels/swatch";
import {
  DEFAULT_BROWSER_PROFILE_SLUG,
  pickNextBrowserProfileColor,
  resolveBrowserProfile,
} from "../profiles";

const CREATE_PROFILE_PAGE_ID = "browser-profile-create";
const MENU_ICON_SIZE = 14;

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedPlus = withUnistyles(Plus);

const mutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const CREATE_LEADING = <ThemedPlus size={MENU_ICON_SIZE} uniProps={mutedMapping} />;

const mutationErrorKeys = {
  duplicate: "workspace.browser.profiles.duplicateName",
  reserved: "workspace.browser.profiles.reservedName",
  invalid: "workspace.browser.profiles.invalidName",
  not_found: "workspace.browser.profiles.notFound",
  io: "workspace.browser.profiles.saveFailed",
} as const satisfies Record<BrowserProfileMutationError, string>;

function ProfileMenuRow({
  profile,
  selected,
  onPick,
}: {
  profile: BrowserProfileEntry;
  selected: boolean;
  onPick: (slug: string) => void;
}): ReactElement {
  const handleSelect = useCallback(() => onPick(profile.slug), [onPick, profile.slug]);
  const leading = useMemo(
    () => <IdentityIconBadge icon={UserRound} color={profile.color} size="sm" />,
    [profile.color],
  );
  return (
    <DropdownMenuItem
      leading={leading}
      selected={selected}
      onSelect={handleSelect}
      testID={`browser-profile-option-${profile.slug}`}
    >
      {profile.name}
    </DropdownMenuItem>
  );
}

function CreateProfileMenuPage({
  defaultColor,
  onCreated,
}: {
  defaultColor: BrowserProfileColor;
  onCreated: (profile: BrowserProfileCatalogEntry) => void;
}): ReactElement {
  const { t } = useTranslation();
  const menu = useMenuContext("CreateProfileMenuPage");
  const [name, setName] = useState("");
  const [color, setColor] = useState<BrowserProfileColor>(defaultColor);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmed = name.trim();
  const handleChangeName = useCallback((value: string) => {
    setName(value);
    setError(null);
  }, []);

  const submit = useCallback(() => {
    if (!trimmed || pending) return;
    const create = getDesktopHost()?.browser?.createProfile;
    if (!create) {
      setError(t("workspace.browser.profiles.saveFailed"));
      return;
    }
    setPending(true);
    setError(null);
    void (async () => {
      try {
        const result = await create({ name: trimmed, color });
        if (!result.ok) {
          setError(t(mutationErrorKeys[result.code]));
          return;
        }
        onCreated(result.profile);
        menu.setOpen(false);
      } catch {
        setError(t("workspace.browser.profiles.saveFailed"));
      } finally {
        setPending(false);
      }
    })();
  }, [color, menu, onCreated, pending, t, trimmed]);

  return (
    <>
      <MenuTextField
        onChangeText={handleChangeName}
        placeholder={t("workspace.browser.profiles.namePlaceholder")}
        autoFocus
        editable={!pending}
        onSubmitEditing={submit}
        testID="browser-create-profile-input"
      />
      <View style={styles.swatches}>
        <WorkspaceLabelSwatchRow
          value={color}
          onChange={setColor}
          disabled={pending}
          testID="browser-create-profile-colors"
        />
      </View>
      <MenuSeparator />
      <DropdownMenuItem
        disabled={!trimmed}
        status={pending ? "pending" : "idle"}
        pendingLabel={t("workspace.browser.profiles.creating")}
        closeOnSelect={false}
        onSelect={submit}
        testID="browser-create-profile-submit"
      >
        {t("workspace.browser.profiles.createProfile")}
      </DropdownMenuItem>
      {error ? <MenuHint testID="browser-create-profile-error">{error}</MenuHint> : null}
    </>
  );
}

export function ProfileSelector({
  selectedSlug,
  catalog,
  triggerStyle,
  refresh,
  onSelect,
}: {
  selectedSlug: string;
  catalog: readonly BrowserProfileCatalogEntry[];
  triggerStyle: (state: { hovered?: boolean; pressed?: boolean }) => StyleProp<ViewStyle>;
  refresh: () => void;
  onSelect: (slug: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const defaultName = t("workspace.browser.profiles.default");
  const selected = useMemo(
    () => resolveBrowserProfile(selectedSlug, catalog, defaultName),
    [catalog, defaultName, selectedSlug],
  );
  const profiles = useMemo<BrowserProfileEntry[]>(
    () => [{ slug: DEFAULT_BROWSER_PROFILE_SLUG, name: defaultName, color: null }, ...catalog],
    [catalog, defaultName],
  );
  const nextColor = useMemo(() => pickNextBrowserProfileColor(catalog), [catalog]);

  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (open) refresh();
    },
    [refresh],
  );

  const handleCreated = useCallback(
    (profile: BrowserProfileCatalogEntry) => {
      refresh();
      onSelect(profile.slug);
    },
    [onSelect, refresh],
  );

  const pages = useMemo<readonly MenuPageDefinition[]>(
    () => [
      {
        id: CREATE_PROFILE_PAGE_ID,
        title: t("workspace.browser.profiles.newProfile"),
        hoverIntent: false,
        content: <CreateProfileMenuPage defaultColor={nextColor} onCreated={handleCreated} />,
      },
    ],
    [handleCreated, nextColor, t],
  );

  const accessibleLabel = t("workspace.browser.profiles.label", { profile: selected.name });

  return (
    <DropdownMenu onOpenChange={handleOpenChange}>
      <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger
            accessibilityLabel={accessibleLabel}
            style={triggerStyle}
            testID="browser-profile-picker"
          >
            <View style={styles.trigger}>
              <IdentityIconBadge icon={UserRound} color={selected.color} size="sm" />
              <ThemedChevronDown size={12} uniProps={extraMutedIconColorMapping} />
            </View>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="center" offset={8}>
          <Text style={styles.tooltipText}>{selected.name}</Text>
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" scrollable maxHeight={360} pages={pages}>
        {profiles.map((profile) => (
          <ProfileMenuRow
            key={profile.slug}
            profile={profile}
            selected={profile.slug === selected.slug}
            onPick={onSelect}
          />
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuSubTrigger
          id={CREATE_PROFILE_PAGE_ID}
          leading={CREATE_LEADING}
          testID="browser-profile-create-trigger"
        >
          {t("workspace.browser.profiles.newProfile")}
        </DropdownMenuSubTrigger>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const styles = StyleSheet.create((theme) => ({
  trigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  // Matches WorkspaceLabelCreatePage: starts on the menu row label rail so field text,
  // first swatch, and commit row share one left edge.
  swatches: {
    paddingHorizontal: menuRowContentInset(theme),
    paddingVertical: theme.spacing[2],
  },
  tooltipText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.popoverForeground,
  },
}));
