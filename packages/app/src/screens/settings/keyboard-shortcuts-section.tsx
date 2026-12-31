import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { View, Text, type PressableStateCallbackType } from "react-native";
import { useIsFocused } from "expo-router/react-navigation";
import MoreHorizontal from "lucide-react-native/icons/ellipsis";
import Pencil from "lucide-react-native/icons/pencil";
import Undo2 from "lucide-react-native/icons/undo-2";
import X from "lucide-react-native/icons/x";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { useSettingsRowLayout } from "@/components/settings/row-density";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SearchField } from "@/components/ui/search-field";
import { Shortcut } from "@/components/ui/shortcut";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { useHeightHeldWhileSearching } from "@/hooks/use-height-held-while-searching";
import { useKeyboardShortcutOverrides } from "@/hooks/use-keyboard-shortcut-overrides";
import { usePluginShortcutSections } from "@/plugins/shortcuts";
import { useInstalledPlugins } from "@/plugins/registry";
import {
  buildShortcutSections,
  type ShortcutRow as ShortcutRowModel,
  type ShortcutSection,
} from "@/core-actions";
import {
  getDisplayPlatform,
  isCaptureComplete,
  normalizeCapturedCombo,
  useHardwareKeyboardPresent,
  useKeybindingRegistry,
  useKeybindings,
  useOverlayRegistration,
  type EffectiveKeybinding,
} from "@/keyboard";
import {
  comboStringToShortcutKeys,
  heldModifiersFromEvent,
  keyboardEventToComboString,
} from "@/keyboard/shortcut-string";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { getDesktopHost } from "@/desktop/host";
import { useActionRegistry } from "@/actions";
import { getShortcutOs } from "@/utils/shortcut-platform";
import { menuNamesByRow } from "./shortcut-row-name";
import {
  actionLabeler,
  captureNoticeFor,
  collisionNoticesFor,
  type ShortcutNotice,
} from "./shortcut-notices";
import {
  holdShortcut,
  NO_SHORTCUT_SEARCH,
  searchShortcuts,
  visibleShortcutSections,
} from "./shortcut-search";

const EMPTY_CAPTURED_COMBOS: string[] = [];

function conflictQueryOptions() {
  const platform = getDisplayPlatform();
  return { mac: platform.isMac, desktop: platform.usesDesktopBindings };
}

function ShortcutNoticeText({ rowId, notice }: { rowId: string; notice: ShortcutNotice }) {
  const { t } = useTranslation();
  if (notice.kind === "refused") {
    return (
      <Text
        style={styles.refusedText}
        accessibilityRole="alert"
        testID={`shortcut-notice-${rowId}`}
      >
        {t("settings.shortcuts.captureRefused")}
      </Text>
    );
  }
  return (
    <Text style={styles.collisionText} testID={`shortcut-notice-${rowId}`}>
      {t("settings.shortcuts.collidesWith", { actions: notice.actionLabels.join(", ") })}
    </Text>
  );
}

/** What a row says under its label: when its shortcut works, and what is wrong with its keys. */
function ShortcutRowHint({
  row,
  notice,
}: {
  row: ShortcutRowModel;
  notice: ShortcutNotice | null;
}) {
  const layout = useSettingsRowLayout();
  return (
    <>
      {row.note ? <Text style={layout.hint}>{row.note}</Text> : null}
      {notice !== null ? <ShortcutNoticeText rowId={row.id} notice={notice} /> : null}
    </>
  );
}

function rowsOfSection(section: ShortcutSection): ShortcutRowModel[] {
  return section.rows;
}

function findBinding(
  bindings: readonly EffectiveKeybinding[],
  bindingId: string | null,
): EffectiveKeybinding | null {
  if (bindingId === null) return null;
  return bindings.find((binding) => binding.id === bindingId) ?? null;
}

const ThemedMoreHorizontal = withUnistyles(MoreHorizontal);
const ThemedPencil = withUnistyles(Pencil);
const ThemedUndo2 = withUnistyles(Undo2);
const ThemedX = withUnistyles(X);

const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const foregroundMutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const bindLeadingIcon = <ThemedPencil size={14} uniProps={foregroundMutedColorMapping} />;
const clearLeadingIcon = <ThemedX size={14} uniProps={foregroundMutedColorMapping} />;
const resetLeadingIcon = <ThemedUndo2 size={14} uniProps={foregroundMutedColorMapping} />;

function ShortcutSequence({
  chord,
  heldModifiers,
}: {
  chord: string[] | null;
  heldModifiers: string | null;
}) {
  const { t } = useTranslation();
  const displayChord = useMemo(() => {
    const combos = [...(chord ?? [])];
    if (heldModifiers) {
      combos.push(heldModifiers);
    }
    return combos.map(comboStringToShortcutKeys);
  }, [chord, heldModifiers]);

  if ((!chord || chord.length === 0) && !heldModifiers) {
    return <Text style={styles.capturingText}>{t("settings.shortcuts.capturePrompt")}</Text>;
  }

  return <Shortcut chord={displayChord} />;
}

interface ShortcutRowContainerProps {
  row: ShortcutRowModel;
  /** What the row's menu button is called to a screen reader. */
  menuName: string;
  hasOverride: boolean;
  isCapturing: boolean;
  capturedCombos: string[];
  heldModifiers: string | null;
  notice: ShortcutNotice | null;
  /** Whether the captured keys can be saved. */
  canSave: boolean;
  onStartCapture: (bindingId: string) => void;
  onSaveCapture: () => void;
  onCancelCapture: () => void;
  onClearOverride: (bindingId: string) => void;
  onRemoveOverride: (bindingId: string) => void;
}

function ShortcutRowContainer({
  row,
  menuName,
  hasOverride,
  isCapturing,
  capturedCombos,
  heldModifiers,
  notice,
  canSave,
  onStartCapture,
  onSaveCapture,
  onCancelCapture,
  onClearOverride,
  onRemoveOverride,
}: ShortcutRowContainerProps) {
  const bindingId = row.binding.id;
  const handleRebind = useCallback(() => onStartCapture(bindingId), [bindingId, onStartCapture]);
  const handleClear = useCallback(() => onClearOverride(bindingId), [bindingId, onClearOverride]);
  const handleReset = useCallback(() => onRemoveOverride(bindingId), [bindingId, onRemoveOverride]);

  return (
    <ShortcutRow
      row={row}
      menuName={menuName}
      hasOverride={hasOverride}
      isCapturing={isCapturing}
      capturedCombos={capturedCombos}
      heldModifiers={heldModifiers}
      notice={notice}
      canSave={canSave}
      onRebind={handleRebind}
      onDone={onSaveCapture}
      onCancel={onCancelCapture}
      onClear={handleClear}
      onReset={handleReset}
    />
  );
}

function ShortcutRowKeys({
  displayChord,
  isCapturing,
  capturedCombos,
  heldModifiers,
}: {
  displayChord: ShortcutKey[][] | null;
  isCapturing: boolean;
  capturedCombos: string[];
  heldModifiers: string | null;
}) {
  const { t } = useTranslation();

  if (isCapturing) {
    return <ShortcutSequence chord={capturedCombos} heldModifiers={heldModifiers} />;
  }
  if (displayChord === null) {
    return <Text style={styles.unassignedText}>{t("settings.shortcuts.unassigned")}</Text>;
  }
  return <Shortcut chord={displayChord} />;
}

function ShortcutActionsMenu({
  row,
  menuName,
  bindLabel,
  showClear,
  showReset,
  onRebind,
  onClear,
  onReset,
}: {
  row: ShortcutRowModel;
  menuName: string;
  bindLabel: "bind" | "rebind";
  showClear: boolean;
  showReset: boolean;
  onRebind: () => void;
  onClear: () => void;
  onReset: () => void;
}) {
  const { t } = useTranslation();
  const triggerStyle = useCallback(
    ({
      pressed,
      hovered,
      open,
    }: PressableStateCallbackType & { hovered?: boolean; open?: boolean }) => [
      styles.menuButton,
      (hovered || open) && styles.menuButtonHovered,
      pressed && styles.menuButtonPressed,
    ],
    [],
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        hitSlop={8}
        style={triggerStyle}
        accessibilityRole="button"
        accessibilityLabel={t("settings.shortcuts.actions.menu", { name: menuName })}
        testID={`shortcut-actions-${row.id}`}
      >
        {({ hovered, open }) => (
          <ThemedMoreHorizontal
            size={14}
            uniProps={hovered || open ? foregroundColorMapping : foregroundMutedColorMapping}
          />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" width={220}>
        <DropdownMenuItem
          leading={bindLeadingIcon}
          onSelect={onRebind}
          testID={`shortcut-bind-${row.id}`}
        >
          {t(`settings.shortcuts.actions.${bindLabel}`)}
        </DropdownMenuItem>
        {showClear && (
          <DropdownMenuItem
            leading={clearLeadingIcon}
            onSelect={onClear}
            testID={`shortcut-clear-${row.id}`}
          >
            {t("settings.shortcuts.actions.clear")}
          </DropdownMenuItem>
        )}
        {showReset && (
          <DropdownMenuItem
            leading={resetLeadingIcon}
            onSelect={onReset}
            testID={`shortcut-reset-${row.id}`}
          >
            {t("settings.shortcuts.actions.reset")}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ShortcutRow({
  row,
  menuName,
  hasOverride,
  isCapturing,
  capturedCombos,
  heldModifiers,
  notice,
  canSave,
  onRebind,
  onDone,
  onCancel,
  onClear,
  onReset,
}: {
  row: ShortcutRowModel;
  menuName: string;
  hasOverride: boolean;
  isCapturing: boolean;
  capturedCombos: string[];
  heldModifiers: string | null;
  notice: ShortcutNotice | null;
  canSave: boolean;
  onRebind: () => void;
  onDone: () => void;
  onCancel: () => void;
  onClear: () => void;
  onReset: () => void;
}) {
  const { t } = useTranslation();
  const hint = useMemo(
    () => (row.note || notice !== null ? <ShortcutRowHint row={row} notice={notice} /> : undefined),
    [notice, row],
  );

  const displayChord = row.chord;
  const showDone = isCapturing && capturedCombos.length > 0;
  const captureComplete = isCaptureComplete(row.binding, capturedCombos);
  const showClear = displayChord !== null;
  // A binding authored with `combo: ""` has nothing to reset to.
  const hasDefault = row.binding.defaultCombo !== "";
  // Reset restores the default, so it is only meaningful when there is a
  // default to restore. A binding that ships without one would otherwise show a
  // Reset that lands on the same "Not set" state Clear already produced.
  const showReset = hasOverride && hasDefault;
  // Nothing is bound in the unassigned state, so there is nothing to *re*-bind.
  const bindLabel = displayChord === null ? "bind" : "rebind";

  return (
    <View style={isCapturing ? styles.rowCapturing : undefined}>
      <SettingsRow label={row.label} hint={hint} testID={`shortcut-row-${row.id}`}>
        <View style={styles.rowActions}>
          <View style={styles.rowKeys}>
            <ShortcutRowKeys
              displayChord={displayChord}
              isCapturing={isCapturing}
              capturedCombos={capturedCombos}
              heldModifiers={heldModifiers}
            />
            {showDone && !captureComplete && (
              <Text style={styles.capturingText}>{t("settings.shortcuts.captureIndexPrompt")}</Text>
            )}
          </View>
          {isCapturing ? (
            <>
              {showDone && (
                <Button variant="ghost" disabled={!captureComplete || !canSave} onPress={onDone}>
                  {t("settings.shortcuts.actions.done")}
                </Button>
              )}
              <Button variant="ghost" onPress={onCancel}>
                {t("settings.shortcuts.actions.cancel")}
              </Button>
            </>
          ) : (
            // Fixed slot, occupied or not, so the keys column keeps one rail on
            // every row instead of sliding with whatever actions the row offers.
            <View style={styles.menuSlot}>
              <ShortcutActionsMenu
                row={row}
                menuName={menuName}
                bindLabel={bindLabel}
                showClear={showClear}
                showReset={showReset}
                onRebind={onRebind}
                onClear={onClear}
                onReset={onReset}
              />
            </View>
          )}
        </View>
      </SettingsRow>
    </View>
  );
}

/** Resets every shortcut, from the page's title row so a search never hides or narrows it. */
export function ResetAllShortcutsAction() {
  const { t } = useTranslation();
  const hardwareKeyboardPresent = useHardwareKeyboardPresent();
  const { hasOverrides, resetAll } = useKeyboardShortcutOverrides();
  const handleResetAll = useCallback(() => void resetAll(), [resetAll]);

  if (!hardwareKeyboardPresent || !hasOverrides) return null;
  return (
    <Button variant="ghost" onPress={handleResetAll}>
      {t("settings.shortcuts.actions.resetAll")}
    </Button>
  );
}

export function KeyboardShortcutsSection() {
  const { t } = useTranslation();
  const hardwareKeyboardPresent = useHardwareKeyboardPresent();
  const [capturingBindingId, setCapturingBindingId] = useState<string | null>(null);
  const [capturedCombos, setCapturedCombos] = useState<string[]>([]);
  const [heldModifiers, setHeldModifiers] = useState<string | null>(null);
  const [search, setSearch] = useState(NO_SHORTCUT_SEARCH);
  const searchRef = useRef<EditingTextInputHandle | null>(null);
  const { overrides, setOverride, clearOverride, removeOverride } = useKeyboardShortcutOverrides();
  const setCapturingShortcut = useKeyboardShortcutsStore((s) => s.setCapturingShortcut);
  const capturing = useKeyboardShortcutsStore((s) => s.capturingShortcut);

  const isFocused = useIsFocused();
  const registry = useKeybindingRegistry();
  const actions = useActionRegistry();
  const bindings = useKeybindings();
  const pluginSections = usePluginShortcutSections(useInstalledPlugins());
  const sections = useMemo(
    () =>
      buildShortcutSections({
        bindings,
        platform: getDisplayPlatform(),
        translate: t,
        sections: pluginSections,
      }),
    [bindings, pluginSections, t],
  );
  const visibleSections = useMemo(
    () => visibleShortcutSections({ sections, search, shortcutOs: getShortcutOs() }),
    [search, sections],
  );
  const handleSearch = useCallback(
    (query: string) => setSearch(searchShortcuts({ sections, query, shortcutOs: getShortcutOs() })),
    [sections],
  );
  const heldResults = useHeightHeldWhileSearching(search.query.trim() !== "");
  const menuNames = useMemo(
    () => menuNamesByRow(sections.flatMap(rowsOfSection), getShortcutOs()),
    [sections],
  );
  const capturingBinding = findBinding(bindings, capturingBindingId);
  const labelForAction = useMemo(() => actionLabeler(sections, actions), [sections, actions]);
  const collisionNotices = useMemo(
    () => collisionNoticesFor(registry, conflictQueryOptions(), labelForAction),
    // Rebuilt with `sections`, which follow `bindings`, so it tracks the registry's conflicts.
    [registry, labelForAction],
  );
  const captureCheck = useMemo(
    () =>
      capturingBinding !== null && capturedCombos.length > 0
        ? registry.checkCapture(
            capturingBinding.id,
            capturedCombos.join(" "),
            conflictQueryOptions(),
          )
        : null,
    [registry, capturingBinding, capturedCombos],
  );

  const cancelCapture = useCallback(() => {
    setCapturedCombos([]);
    setHeldModifiers(null);
    setCapturingBindingId(null);
    setCapturingShortcut(false);
  }, [setCapturingShortcut]);

  const startCapture = useCallback(
    (bindingId: string) => {
      // A focused text control on a phone or tablet types a key before the recording sees it.
      searchRef.current?.blur();
      setCapturedCombos([]);
      setHeldModifiers(null);
      setCapturingBindingId(bindingId);
      setCapturingShortcut(true);
    },
    [setCapturingShortcut],
  );

  const saveCapture = useCallback(() => {
    if (
      capturingBinding === null ||
      !isCaptureComplete(capturingBinding, capturedCombos) ||
      captureCheck?.canFire !== true
    ) {
      return;
    }
    setSearch((current) => holdShortcut(current, capturingBinding.id));
    void setOverride(capturingBinding.id, capturedCombos.join(" "));
    cancelCapture();
  }, [capturingBinding, capturedCombos, captureCheck, setOverride, cancelCapture]);

  useEffect(() => {
    if (!isFocused && capturingBindingId !== null) {
      cancelCapture();
    }
  }, [isFocused, capturingBindingId, cancelCapture]);

  useOverlayRegistration({
    active: capturingBindingId !== null,
    layer: 0,
    keys: [],
    manageFocus: false,
    onKeyDown(event) {
      if (capturingBinding === null) return false;
      event.preventDefault();
      if (event.code === "Backspace" && heldModifiersFromEvent(event) === null) {
        setCapturedCombos((current) => current.slice(0, -1));
        return true;
      }
      const comboString = keyboardEventToComboString(event);
      if (comboString === null) {
        setHeldModifiers(heldModifiersFromEvent(event));
        return true;
      }
      setHeldModifiers(null);
      const capturedCombo = normalizeCapturedCombo(capturingBinding, comboString);
      setCapturedCombos((current) => [...current, capturedCombo]);
      return true;
    },
  });

  useEffect(() => {
    return () => {
      setCapturingShortcut(false);
    };
  }, [setCapturingShortcut]);

  // Suppress desktop zoom accelerators while capturing so combos like Cmd+- are
  // recorded instead of zooming the window. No-op outside Electron.
  useEffect(() => {
    if (!capturing) return;
    const menu = getDesktopHost()?.menu;
    void menu?.setCapturingShortcut?.(true);
    return () => {
      void menu?.setCapturingShortcut?.(false);
    };
  }, [capturing]);

  const handleClearOverride = useCallback(
    (bindingId: string) => {
      setSearch((current) => holdShortcut(current, bindingId));
      void clearOverride(bindingId);
    },
    [clearOverride],
  );
  const handleRemoveOverride = useCallback(
    (bindingId: string) => {
      setSearch((current) => holdShortcut(current, bindingId));
      void removeOverride(bindingId);
    },
    [removeOverride],
  );

  if (!hardwareKeyboardPresent) return null;

  return (
    <>
      <SettingsSection>
        <View style={styles.searchRow}>
          <SearchField
            ref={searchRef}
            value={search.query}
            onChangeText={handleSearch}
            onFocus={cancelCapture}
            placeholder={t("settings.shortcuts.searchPlaceholder")}
            clearAccessibilityLabel={t("settings.shortcuts.clearSearch")}
            clearOnEscape
            testID="shortcuts-search"
          />
        </View>
      </SettingsSection>
      <View style={heldResults.style} onLayout={heldResults.onLayout}>
        {visibleSections.map((section) => (
          <SettingsSection key={section.id} title={section.title}>
            <SettingsCard>
              {section.rows.map(function (row) {
                const bindingId = row.binding.id;
                // `in`, not a truthiness check: an unassigned shortcut stores
                // null, and Reset has to stay available to undo it.
                const hasOverride = bindingId in overrides;
                const captureNotice =
                  captureCheck === null
                    ? null
                    : captureNoticeFor(captureCheck, row.binding.actionId, labelForAction);

                return (
                  <ShortcutRowContainer
                    key={row.id}
                    row={row}
                    menuName={menuNames.get(row.id) ?? row.label}
                    hasOverride={hasOverride}
                    isCapturing={capturingBindingId === bindingId}
                    capturedCombos={
                      capturingBindingId === bindingId ? capturedCombos : EMPTY_CAPTURED_COMBOS
                    }
                    heldModifiers={capturingBindingId === bindingId ? heldModifiers : null}
                    notice={
                      capturingBindingId === bindingId
                        ? captureNotice
                        : (collisionNotices.get(bindingId) ?? null)
                    }
                    canSave={capturingBindingId !== bindingId || captureCheck?.canFire === true}
                    onStartCapture={startCapture}
                    onSaveCapture={saveCapture}
                    onCancelCapture={cancelCapture}
                    onClearOverride={handleClearOverride}
                    onRemoveOverride={handleRemoveOverride}
                  />
                );
              })}
            </SettingsCard>
          </SettingsSection>
        ))}
        {visibleSections.length === 0 ? (
          <SettingsCard>
            <Text style={styles.noMatches}>
              {t("settings.shortcuts.noSearchMatches", { query: search.query.trim() })}
            </Text>
          </SettingsCard>
        ) : null}
      </View>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  searchRow: {
    flexDirection: "row",
  },
  noMatches: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[6],
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  rowCapturing: {
    backgroundColor: theme.colors.surface2,
  },
  rowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  rowKeys: {
    alignItems: "flex-end",
  },
  menuSlot: {
    width: 32,
    height: 32,
  },
  menuButton: {
    width: 32,
    height: 32,
    borderRadius: theme.borderRadius.lg,
    alignItems: "center",
    justifyContent: "center",
  },
  menuButtonHovered: {
    backgroundColor: theme.colors.surface2,
  },
  menuButtonPressed: {
    backgroundColor: theme.colors.surface3,
  },
  capturingText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  unassignedText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  refusedText: {
    marginTop: theme.spacing[1],
    fontSize: theme.fontSize.sm,
    color: theme.colors.palette.red[300],
  },
  collisionText: {
    marginTop: theme.spacing[1],
    fontSize: theme.fontSize.sm,
    color: theme.colors.statusWarning,
  },
}));
