import {
  buttonPageId,
  type ResolvedPluginButtonBehavior as PluginButtonBehavior,
  type ResolvedPluginButtonMenuEntry as PluginButtonMenuEntry,
} from "./validation";
import type { PluginButtonIcon, PluginHostProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  useCallback,
  useId,
  useMemo,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import { Pressable, Text, View, useWindowDimensions } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import AlertCircle from "lucide-react-native/icons/circle-alert";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronUp from "lucide-react-native/icons/chevron-up";
import MoreHorizontal from "lucide-react-native/icons/ellipsis";
import { useTranslation } from "react-i18next";
import {
  MenuRoot,
  MenuTrigger,
  MenuItem,
  MenuSeparator,
  MenuSubTrigger,
  useMenuContext,
  useMenuTrigger,
  type MenuPageDefinition,
} from "@/components/ui/menu";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { HEADER_CONTROL_HEIGHT } from "@/components/ui/control-geometry";
import {
  measureWidePluginHeaderButtonsMaxWidth,
  partitionPluginHeaderButtons,
  PLUGIN_HEADER_BUTTON_MAX_WIDTH,
  PLUGIN_HEADER_WIDE_GAP,
} from "./layout";
import {
  iconButtonChromeStyle,
  type IconButtonChromeState,
} from "@/components/ui/icon-button-chrome";
import { Pill, PILL_ICON_SIZE, type PillProps } from "@/components/ui/pill";
import { isIOS } from "@/constants/platform";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-context";
import { useHosts } from "@/runtime/host-runtime";
import type { Theme } from "@/styles/theme";
import { createPluginClientStateSource } from "../client-state/source";
import { pluginIconComponent } from "../icons";
import {
  PluginEnvironmentProvider,
  PluginPopoverContent,
  PluginPopoverSurface,
  type PluginEnvironment,
} from "../popover";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import { toPluginTheme } from "../theme";
import { buttonMatches, isAccountSwitcher, type RegisteredPluginButton } from "./model";
import { pluginButtonStore } from "./store";
import { PluginMarkdownSurface } from "../markdown-surface";
import { usePluginHostNavigation } from "../host-navigation";
import { resolvePluginPlatform } from "../platform";

interface ButtonView {
  entry: RegisteredPluginButton;
  props: PluginHostProps & RegisteredPluginButton["context"];
  environment: PluginEnvironment;
  toast: ReturnType<typeof useToast>;
}

const ROOT_PATH: readonly string[] = [];

const pluginThemeMapping = (theme: Theme) => ({ theme: toPluginTheme(theme) });
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const errorIconMapping = (theme: Theme) => ({ color: theme.colors.statusDanger });
const ThemedMoreIcon = withUnistyles(MoreHorizontal);
const ThemedErrorIcon = withUnistyles(AlertCircle);

function headerButtonStyle(compact: boolean, state: IconButtonChromeState, disabled = false) {
  if (compact) return iconButtonChromeStyle({ size: "large", state, disabled });
  return [
    styles.headerButton,
    styles.button,
    (state.hovered || state.pressed || state.open) && styles.active,
    disabled && styles.disabled,
  ];
}

function ButtonEnvironment({ view, children }: { view: ButtonView; children: ReactNode }) {
  return (
    <PluginEnvironmentProvider environment={view.environment}>{children}</PluginEnvironmentProvider>
  );
}

function ButtonGlyph({
  view,
  icon,
  size,
}: {
  view: ButtonView;
  icon: PluginButtonIcon;
  size: number;
}) {
  const Icon = pluginIconComponent(icon);
  return <Icon {...view.props} size={size} color={view.props.theme.colors.foregroundMuted} />;
}

function ButtonIcon({ view, icon }: { view: ButtonView; icon: PluginButtonIcon }) {
  return (
    <View
      style={styles.icon}
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <ButtonGlyph view={view} icon={icon} size={16} />
    </View>
  );
}

/** A composer pill that opens its button's menu or popover above it. */
function ComposerMenuPill({ ref, onPress, disabled, accessibilityState, ...props }: PillProps) {
  const trigger = useMenuTrigger({ ref, disabled: Boolean(disabled), onPress });
  const state = useMemo(
    () => ({ ...accessibilityState, expanded: trigger.open }),
    [accessibilityState, trigger.open],
  );
  return (
    <Pill
      {...props}
      {...trigger.webProps}
      ref={trigger.ref}
      disabled={disabled}
      accessibilityState={state}
      onPress={trigger.onPress}
    />
  );
}

function pressButton(view: ButtonView, path: readonly string[]) {
  void pluginButtonStore.run(view.entry.key, path).catch((error: unknown) => {
    view.toast.error(error instanceof Error ? error.message : String(error));
  });
}

function visibleMenuItems(
  items: readonly PluginButtonMenuEntry[],
): readonly PluginButtonMenuEntry[] {
  const visible: PluginButtonMenuEntry[] = [];
  for (const item of items) {
    if (item.kind === "item" && item.visible === false) continue;
    if (item.kind === "separator" && (visible.length === 0 || visible.at(-1)?.kind === "separator"))
      continue;
    visible.push(item);
  }
  if (visible.at(-1)?.kind === "separator") visible.pop();
  return visible;
}

function ButtonMenuItem({
  view,
  title,
  icon,
  behavior,
  disabled,
  path,
  pageId,
}: {
  view: ButtonView;
  title: string;
  icon?: PluginButtonIcon;
  behavior: PluginButtonBehavior;
  disabled: boolean;
  path: readonly string[];
  pageId: string;
}) {
  const select = useCallback(() => pressButton(view, path), [view, path]);
  const leading = useMemo(
    () => (icon ? <ButtonIcon view={view} icon={icon} /> : null),
    [icon, view],
  );
  if (behavior.kind !== "action") {
    return (
      <MenuSubTrigger id={pageId} leading={leading} disabled={disabled}>
        {title}
      </MenuSubTrigger>
    );
  }
  return (
    <MenuItem onSelect={select} leading={leading} disabled={disabled}>
      {title}
    </MenuItem>
  );
}

function ButtonPopoverBody({
  view,
  Content,
}: {
  view: ButtonView;
  Content: Extract<PluginButtonBehavior, { kind: "popover" }>["Content"];
}) {
  const menu = useMenuContext("PluginButton");
  const close = useCallback(() => menu.setOpen(false), [menu]);
  const navigation = usePluginHostNavigation(view.entry.installation.serverId, {
    onNavigate: close,
  });
  return (
    <PluginPopoverContent leave={close}>
      <Content {...view.props} navigation={navigation} close={close} />
    </PluginPopoverContent>
  );
}

function ButtonBody({
  view,
  behavior,
  path,
}: {
  view: ButtonView;
  behavior: PluginButtonBehavior;
  path: readonly string[];
}) {
  if (behavior.kind === "popover") {
    return <ButtonPopoverBody view={view} Content={behavior.Content} />;
  }
  if (behavior.kind !== "menu") return null;
  return visibleMenuItems(behavior.items).map((item) => {
    if (item.kind === "separator") return <MenuSeparator key={item.id} />;
    const itemPath = [...path, item.id];
    return (
      <ButtonMenuItem
        key={item.id}
        view={view}
        title={item.title}
        icon={item.icon}
        behavior={item.behavior}
        disabled={view.entry.pending || view.entry.button.disabled || item.disabled === true}
        path={itemPath}
        pageId={buttonPageId(view.entry.key, itemPath)}
      />
    );
  });
}

function ButtonSurfaceBody({
  view,
  behavior,
  path,
}: {
  view: ButtonView;
  behavior: PluginButtonBehavior;
  path: readonly string[];
}) {
  return (
    <SurfaceErrorBoundary installation={view.entry.installation} Surface={behavior}>
      <PluginMarkdownSurface serverId={view.entry.installation.serverId} {...view.entry.context}>
        <ButtonEnvironment view={view}>
          <ButtonBody view={view} behavior={behavior} path={path} />
        </ButtonEnvironment>
      </PluginMarkdownSurface>
    </SurfaceErrorBoundary>
  );
}

type RenderButtonPage = (behavior: PluginButtonBehavior, path: readonly string[]) => ReactNode;

/** A page for every menu and popover item below `behavior`, depth first. */
function buttonPages(
  key: number,
  behavior: PluginButtonBehavior,
  path: readonly string[],
  render: RenderButtonPage,
): MenuPageDefinition[] {
  if (behavior.kind !== "menu") return [];
  return behavior.items.flatMap((item) => {
    if (item.kind === "separator" || item.visible === false || item.behavior.kind === "action")
      return [];
    const itemPath = [...path, item.id];
    return [
      {
        id: buttonPageId(key, itemPath),
        title: item.title,
        hoverIntent: item.behavior.kind === "menu",
        scrollable: item.behavior.kind === "menu",
        content: render(item.behavior, itemPath),
      },
      ...buttonPages(key, item.behavior, itemPath, render),
    ];
  });
}

function ButtonControl({ view }: { view: ButtonView }) {
  const { entry, props } = view;
  const { button } = entry;
  const composer = entry.placement === "composer";
  const disabled = button.disabled || entry.pending;
  const expanded = button.behavior.kind !== "action";
  // A chevron marks a button that opens something. Composer pills keep their label on compact and
  // open their surface above, so theirs points up and shows at every width; compact headers drop
  // the label and the chevron with it.
  const chevron = expanded && (composer || !props.layout.compact);
  const Chevron = composer ? ChevronUp : ChevronDown;
  let label = button.label;
  if (composer) label = button.label ?? button.title;
  else if (props.layout.compact) label = undefined;
  const press = useCallback(() => pressButton(view, []), [view]);
  const control = useId();
  const open = entry.openIn === control;
  const setOpen = useCallback(
    (next: boolean) => pluginButtonStore.setOpen(entry.key, control, next),
    [entry.key, control],
  );
  const headerStyle = useCallback(
    ({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) =>
      headerButtonStyle(props.layout.compact, { hovered, pressed, open }, disabled),
    [disabled, open, props.layout.compact],
  );
  const accessibilityState = useMemo(
    () => ({ busy: entry.pending, disabled }),
    [entry.pending, disabled],
  );
  const mutedColor = props.theme.colors.foregroundMuted;
  const pillIcon = useMemo(
    () =>
      entry.pending ? (
        <LoadingSpinner size={PILL_ICON_SIZE} color={mutedColor} />
      ) : (
        <View
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <ButtonGlyph view={view} icon={button.icon} size={PILL_ICON_SIZE} />
        </View>
      ),
    [button.icon, entry.pending, mutedColor, view],
  );
  const pillChevron = useMemo(
    () =>
      chevron ? (
        <View testID="plugin-button-chevron">
          <Chevron size={12} color={mutedColor} />
        </View>
      ) : undefined,
    [Chevron, chevron, mutedColor],
  );
  let trigger: ReactElement;
  if (composer) {
    const pillProps: PillProps = {
      accessibilityRole: "button",
      accessibilityLabel: button.title,
      accessibilityState,
      disabled,
      raised: open,
      icon: pillIcon,
      label,
      trailing: pillChevron,
      style: styles.composerPill,
    };
    trigger = expanded ? (
      <ComposerMenuPill {...pillProps} />
    ) : (
      <Pill {...pillProps} onPress={press} />
    );
  } else {
    const contents = (
      <>
        {entry.pending ? (
          <View style={styles.icon}>
            <LoadingSpinner size={14} color={mutedColor} />
          </View>
        ) : (
          <ButtonIcon view={view} icon={button.icon} />
        )}
        {label ? (
          <Text numberOfLines={1} style={styles.label}>
            {label}
          </Text>
        ) : null}
        {chevron ? (
          <View testID="plugin-button-chevron">
            <Chevron size={12} color={mutedColor} />
          </View>
        ) : null}
      </>
    );
    trigger = expanded ? (
      <MenuTrigger
        accessibilityRole="button"
        accessibilityLabel={button.title}
        accessibilityState={accessibilityState}
        disabled={disabled}
        style={headerStyle}
      >
        {contents}
      </MenuTrigger>
    ) : (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={button.title}
        accessibilityState={accessibilityState}
        disabled={disabled}
        onPress={press}
        style={headerStyle}
      >
        {contents}
      </Pressable>
    );
  }
  const pages = useMemo(
    () =>
      buttonPages(entry.key, button.behavior, ROOT_PATH, (behavior, path) => (
        <ButtonSurfaceBody view={view} behavior={behavior} path={path} />
      )),
    [view, entry.key, button.behavior],
  );
  return (
    <MenuRoot compactMode="sheet" open={open} onOpenChange={setOpen}>
      <Tooltip enabledOnDesktop={!open} enabledOnMobile={false}>
        <TooltipTrigger asChild>{trigger}</TooltipTrigger>
        <TooltipContent>
          <Text style={styles.tooltipLabel}>{button.title}</Text>
        </TooltipContent>
      </Tooltip>
      {expanded ? (
        <PluginPopoverSurface
          sheetTitle={button.title}
          side={composer ? "top" : "bottom"}
          align={composer ? "start" : "end"}
          offset={composer ? 12 : 4}
          scrollable={button.behavior.kind === "menu"}
          pages={pages}
        >
          <ButtonSurfaceBody view={view} behavior={button.behavior} path={ROOT_PATH} />
        </PluginPopoverSurface>
      ) : null}
    </MenuRoot>
  );
}

function BrokenButton({
  title,
  error,
  compact,
}: {
  title: string;
  error: string;
  compact: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        accessibilityRole="button"
        accessibilityLabel={title}
        disabled
        style={headerButtonStyle(compact, {}, true)}
      >
        <ThemedErrorIcon size={16} uniProps={errorIconMapping} />
      </TooltipTrigger>
      <TooltipContent>
        <Text style={styles.tooltipLabel}>{error}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function createButtonView({
  entry,
  toast,
  compact,
  hostLabel,
  theme,
}: {
  entry: RegisteredPluginButton;
  toast: ReturnType<typeof useToast>;
  compact: boolean;
  hostLabel: string;
  theme: PluginTheme;
}): ButtonView {
  return {
    entry,
    toast,
    environment: {
      installation: entry.installation,
      toast,
      state: createPluginClientStateSource(entry.installation.serverId),
    },
    props: {
      ...entry.context,
      theme,
      host: { id: entry.installation.serverId, label: hostLabel },
      layout: { compact, platform: resolvePluginPlatform() },
    },
  };
}

function PluginButtonHost({
  entry,
  compact,
  hostLabel,
  theme,
}: {
  entry: RegisteredPluginButton;
  compact: boolean;
  hostLabel: string;
  theme: PluginTheme;
}) {
  const toast = useToast();
  const view = useMemo(
    () => createButtonView({ entry, toast, compact, hostLabel, theme }),
    [entry, toast, compact, hostLabel, theme],
  );
  const renderError = useCallback(
    (error: string) => <BrokenButton title={entry.button.title} error={error} compact={compact} />,
    [entry.button.title, compact],
  );
  return (
    <SurfaceErrorBoundary
      installation={entry.installation}
      Surface={entry.button.icon}
      renderError={renderError}
    >
      <ButtonEnvironment view={view}>
        <ButtonControl view={view} />
      </ButtonEnvironment>
    </SurfaceErrorBoundary>
  );
}

const ThemedPluginButton = withUnistyles(PluginButtonHost);

/**
 * Each row and page of a shared menu resolves its own installation's runtime: one menu can hold
 * buttons from several plugins, and none of them may run through another's host client.
 */
function useMenuButtonView(entry: RegisteredPluginButton, theme: PluginTheme): ButtonView {
  const toast = useToast();
  const compact = useIsCompactFormFactor();
  const hosts = useHosts();
  const serverId = entry.installation.serverId;
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  return useMemo(
    () => createButtonView({ entry, toast, compact, hostLabel, theme }),
    [entry, toast, compact, hostLabel, theme],
  );
}

function MenuButtonRow({ entry, theme }: { entry: RegisteredPluginButton; theme: PluginTheme }) {
  const view = useMenuButtonView(entry, theme);
  const { t } = useTranslation();
  const { button } = entry;
  const accountIcon = useMemo(
    () =>
      isIOS && isAccountSwitcher(entry) ? <ButtonIcon view={view} icon={button.icon} /> : null,
    [entry, view, button.icon],
  );
  if (accountIcon) {
    return (
      <SurfaceErrorBoundary installation={entry.installation} Surface={button.icon}>
        <ButtonEnvironment view={view}>
          <MenuSubTrigger
            id={buttonPageId(entry.key, ROOT_PATH)}
            testID="chat-switch-account"
            leading={accountIcon}
            disabled={button.disabled || entry.pending}
            value={button.label ?? button.title}
          >
            {t("sidebar.switchAccount")}
          </MenuSubTrigger>
        </ButtonEnvironment>
      </SurfaceErrorBoundary>
    );
  }
  return (
    <SurfaceErrorBoundary installation={entry.installation} Surface={button.icon}>
      <ButtonEnvironment view={view}>
        <ButtonMenuItem
          view={view}
          title={button.title}
          icon={button.icon}
          behavior={button.behavior}
          disabled={button.disabled || entry.pending}
          path={ROOT_PATH}
          pageId={buttonPageId(entry.key, ROOT_PATH)}
        />
      </ButtonEnvironment>
    </SurfaceErrorBoundary>
  );
}

function MenuButtonPage({
  entry,
  behavior,
  path,
  theme,
}: {
  entry: RegisteredPluginButton;
  behavior: PluginButtonBehavior;
  path: readonly string[];
  theme: PluginTheme;
}) {
  const view = useMenuButtonView(entry, theme);
  return <ButtonSurfaceBody view={view} behavior={behavior} path={path} />;
}

const ThemedMenuButtonRow = withUnistyles(MenuButtonRow);
const ThemedMenuButtonPage = withUnistyles(MenuButtonPage);

export interface PluginButtonsMenu {
  /** One row per button, in registration order. Render them on the menu's root page. */
  rows: ReactElement[];
  /** The pages those rows lead to. Pass them to the menu's surface. */
  pages: MenuPageDefinition[];
}

function buttonsMenu(
  entries: readonly RegisteredPluginButton[],
  title?: string,
): PluginButtonsMenu {
  const rows = entries.map((entry) => (
    <ThemedMenuButtonRow key={entry.key} entry={entry} uniProps={pluginThemeMapping} />
  ));
  const pages = entries.flatMap((entry): MenuPageDefinition[] => {
    const { behavior } = entry.button;
    if (behavior.kind === "action") return [];
    const render: RenderButtonPage = (pageBehavior, path) => (
      <ThemedMenuButtonPage
        entry={entry}
        behavior={pageBehavior}
        path={path}
        uniProps={pluginThemeMapping}
      />
    );
    return [
      {
        id: buttonPageId(entry.key, ROOT_PATH),
        title: title ?? entry.button.title,
        hoverIntent: false,
        scrollable: behavior.kind === "menu",
        content: render(behavior, ROOT_PATH),
      },
      ...buttonPages(entry.key, behavior, ROOT_PATH, render),
    ];
  });
  return { rows, pages };
}

function OverflowSurface({ entries }: { entries: readonly RegisteredPluginButton[] }) {
  const { t } = useTranslation();
  const menu = useMemo(() => buttonsMenu(entries), [entries]);
  return (
    <PluginPopoverSurface
      sheetTitle={t("workspace.git.actions.moreActions")}
      align="end"
      scrollable
      pages={menu.pages}
    >
      {menu.rows}
    </PluginPopoverSurface>
  );
}

const NO_BUTTONS: readonly RegisteredPluginButton[] = [];
function noButtons() {
  return NO_BUTTONS;
}
function noopSubscribe() {
  return () => {};
}

function useButtons(serverId: string, workspaceId: string, agentId: string | null, enabled = true) {
  const snapshot = enabled ? pluginButtonStore.getSnapshot : noButtons;
  const entries = useSyncExternalStore(
    enabled ? pluginButtonStore.subscribe : noopSubscribe,
    snapshot,
    snapshot,
  );
  return useMemo(
    () => entries.filter((entry) => buttonMatches(entry, serverId, workspaceId, agentId)),
    [entries, serverId, workspaceId, agentId],
  );
}

/** Lightweight presence check for `PluginComposerPills` on one agent tab. */
export function useHasPluginComposerPills(
  serverId: string,
  workspaceId: string,
  agentId: string,
): boolean {
  const getSnapshot = useCallback(
    () =>
      pluginButtonStore
        .getSnapshot()
        .some(
          (entry) =>
            buttonMatches(entry, serverId, workspaceId, agentId) &&
            (!isIOS || !isAccountSwitcher(entry)),
        ),
    [agentId, serverId, workspaceId],
  );
  return useSyncExternalStore(pluginButtonStore.subscribe, getSnapshot, getSnapshot);
}

export function PluginComposerPills({
  serverId,
  workspaceId,
  agentId,
  compact,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  compact: boolean;
}) {
  const entries = useButtons(serverId, workspaceId, agentId);
  const hosts = useHosts();
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  return entries
    .filter((entry) => !isIOS || !isAccountSwitcher(entry))
    .map((entry) => (
      <ThemedPluginButton
        key={entry.key}
        entry={entry}
        compact={compact}
        hostLabel={hostLabel}
        uniProps={pluginThemeMapping}
      />
    ));
}

/**
 * A workspace's header buttons as rows and pages of a host menu. Compact headers have no room for
 * the buttons themselves, so the workspace menu carries them instead.
 */
export function usePluginWorkspaceMenu(serverId: string, workspaceId: string): PluginButtonsMenu {
  const entries = useButtons(serverId, workspaceId, null);
  return useMemo(() => buttonsMenu(entries), [entries]);
}

/** Worst-case inline width of `PluginHeaderButtons` for this workspace on wide layouts. */
export function useWidePluginHeaderButtonsMaxWidth(serverId: string, workspaceId: string): number {
  const count = useButtons(serverId, workspaceId, null).length;
  const { width } = useWindowDimensions();
  return measureWidePluginHeaderButtonsMaxWidth(count, width);
}

/** The same menu engine handles account choice and its nested plugin actions. */
export function useChatAccountMenu(
  serverId: string,
  workspaceId: string,
  agentId?: string,
): PluginButtonsMenu {
  const { t } = useTranslation();
  const entries = useButtons(serverId, workspaceId, agentId ?? null, isIOS && Boolean(agentId));
  return useMemo(
    () => buttonsMenu(entries.filter(isAccountSwitcher), t("sidebar.switchAccount")),
    [entries, t],
  );
}

export function PluginHeaderButtons({
  serverId,
  workspaceId,
}: {
  serverId: string;
  workspaceId: string;
}) {
  const entries = useButtons(serverId, workspaceId, null);
  const compact = useIsCompactFormFactor();
  const { width } = useWindowDimensions();
  const hosts = useHosts();
  const { t } = useTranslation();
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  const { visible, overflow } = partitionPluginHeaderButtons(entries, compact, width);
  const overflowStyle = useCallback(
    (state: IconButtonChromeState) => headerButtonStyle(compact, state),
    [compact],
  );
  if (entries.length === 0) return null;
  return (
    <View
      accessibilityRole="toolbar"
      accessibilityLabel={t("workspace.header.actions.workspaceActions")}
      style={[
        styles.headerButtons,
        compact ? styles.headerButtonsCompact : styles.headerButtonsWide,
      ]}
    >
      {visible.map((entry) => (
        <ThemedPluginButton
          key={entry.key}
          entry={entry}
          compact={compact}
          hostLabel={hostLabel}
          uniProps={pluginThemeMapping}
        />
      ))}
      {overflow.length > 0 ? (
        <MenuRoot compactMode="sheet">
          <MenuTrigger
            accessibilityRole="button"
            accessibilityLabel={t("workspace.git.actions.moreActions")}
            style={overflowStyle}
          >
            <ThemedMoreIcon size={16} uniProps={mutedIconMapping} />
          </MenuTrigger>
          <OverflowSurface entries={overflow} />
        </MenuRoot>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  headerButtons: {
    flexDirection: "row",
    alignItems: "center",
  },
  headerButtonsCompact: {
    gap: theme.spacing[1],
  },
  headerButtonsWide: {
    gap: PLUGIN_HEADER_WIDE_GAP,
  },
  headerButton: {
    height: HEADER_CONTROL_HEIGHT,
    minWidth: HEADER_CONTROL_HEIGHT,
    paddingHorizontal: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
  },
  button: { flexShrink: 1, minWidth: 0, maxWidth: PLUGIN_HEADER_BUTTON_MAX_WIDTH },
  active: { backgroundColor: theme.colors.surface2 },
  disabled: { opacity: theme.opacity[50] },
  tooltipLabel: { fontSize: theme.fontSize.sm, color: theme.colors.foreground },
  composerPill: { maxWidth: 240 },
  label: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted, flexShrink: 1 },
  icon: {
    width: 16,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    overflow: "hidden",
  },
}));
