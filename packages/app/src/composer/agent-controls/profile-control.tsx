import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Text, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import Pencil from "lucide-react-native/icons/pencil";
import {
  AgentProfileGlyph,
  type AgentProfilePicker,
  type AgentProfilePickerRow,
  type ResolvedAgentProfile,
} from "@/agent-profiles";
import { SheetHeaderIconButton, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Combobox, ComboboxItem, type ComboboxOption } from "@/components/ui/combobox";
import { ComboboxTrigger } from "@/components/ui/combobox-trigger";
import { toolbarContentSlot, toolbarSlot } from "@/components/ui/control-geometry";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ControlTooltipHint } from "@/composer/agent-controls/composer-control";
import { ComposerToolbarGlyph } from "@/composer/agent-controls/glyph";
import { useComposerControlLayout } from "@/composer/agent-controls/layout-context";
import { getAgentControlHintKey } from "@/composer/agent-controls/utils";
import { ICON_SIZE } from "@/styles/theme";

interface ProfileComboboxOptionProps {
  option: ComboboxOption;
  row: AgentProfilePickerRow | undefined;
  serverId: string | null;
  selected: boolean;
  active: boolean;
  onPress: () => void;
}

function ProfileComboboxOption({
  option,
  row,
  serverId,
  selected,
  active,
  onPress,
}: ProfileComboboxOptionProps) {
  const leadingSlot = useMemo(
    () =>
      row ? (
        <AgentProfileGlyph
          icon={row.icon}
          color={row.color}
          provider={row.provider}
          serverId={serverId}
          size={ICON_SIZE.sm}
        />
      ) : null,
    [row, serverId],
  );
  return (
    <ComboboxItem
      label={option.label}
      description={option.description}
      selected={selected}
      active={active}
      onPress={onPress}
      leadingSlot={leadingSlot}
      testID={`profile-control-option-${option.id}`}
    />
  );
}

function normalizeSearchQuery(value: string): string {
  return value.trim().toLowerCase();
}

export interface AgentProfileControlProps {
  activeProfile: ResolvedAgentProfile | null;
  agentProfiles: AgentProfilePicker | null;
  provider: string;
  serverId: string | null;
  disabled?: boolean;
  onApplyProfile?: (profileId: string) => void;
  onEditProfiles?: () => void;
  onOpen?: () => void;
  onClose?: () => void;
}

export function AgentProfileControl({
  activeProfile,
  agentProfiles,
  provider,
  serverId,
  disabled = false,
  onApplyProfile,
  onEditProfiles,
  onOpen,
  onClose,
}: AgentProfileControlProps) {
  const { glyphs, presentation } = useComposerControlLayout();
  const { t } = useTranslation();
  const anchorRef = useRef<View>(null);
  const openRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const rows = agentProfiles?.rows;
  const rowsById = useMemo(() => {
    const map = new Map<string, AgentProfilePickerRow>();
    for (const row of rows ?? []) {
      map.set(row.id, row);
    }
    return map;
  }, [rows]);

  const allOptions = useMemo<ComboboxOption[]>(
    () =>
      (rows ?? []).map((row) => ({
        id: row.id,
        label: row.name,
        description: row.summary,
      })),
    [rows],
  );

  const options = useMemo<ComboboxOption[]>(() => {
    const query = normalizeSearchQuery(searchQuery);
    if (!query) return allOptions;
    return allOptions.filter(
      (option) =>
        option.label.toLowerCase().includes(query) ||
        (option.description?.toLowerCase().includes(query) ?? false),
    );
  }, [allOptions, searchQuery]);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      const wasOpen = openRef.current;
      openRef.current = next;
      setOpen(next);
      if (next) {
        if (!wasOpen) onOpen?.();
        return;
      }
      setSearchQuery("");
      if (wasOpen) onClose?.();
    },
    [onClose, onOpen],
  );

  const canOpen = agentProfiles !== null;
  const isDisabled = disabled || !canOpen;
  const showLabel = presentation.showProfileLabel;
  const showCaret = !presentation.foldControls && presentation.showCarets && canOpen;
  const glyphRole = showLabel ? "label" : "icon";
  const glyph = glyphs[glyphRole];

  const handlePress = useCallback(() => {
    if (!canOpen) return;
    handleOpenChange(!open);
  }, [canOpen, handleOpenChange, open]);

  const handleSelect = useCallback(
    (profileId: string) => {
      onApplyProfile?.(profileId);
      handleOpenChange(false);
    },
    [handleOpenChange, onApplyProfile],
  );

  const handleEditProfiles = useCallback(() => {
    handleOpenChange(false);
    onEditProfiles?.();
  }, [handleOpenChange, onEditProfiles]);

  const renderOption = useCallback(
    (args: {
      option: ComboboxOption;
      selected: boolean;
      active: boolean;
      onPress: () => void;
    }): ReactElement => (
      <ProfileComboboxOption
        option={args.option}
        row={rowsById.get(args.option.id)}
        serverId={serverId}
        selected={args.selected}
        active={args.active}
        onPress={args.onPress}
      />
    ),
    [rowsById, serverId],
  );

  const hasRows = allOptions.length > 0;
  const sheetHeader = useMemo<SheetHeader>(
    () => ({
      title: t("modelSelector.profiles"),
      actions: onEditProfiles ? (
        <SheetHeaderIconButton
          icon={Pencil}
          label={t("modelSelector.editProfilesLabel")}
          onPress={handleEditProfiles}
          testID="profile-control-edit"
        />
      ) : undefined,
      search: hasRows
        ? {
            onChange: setSearchQuery,
            placeholder: t("agentControls.profile.searchPlaceholder"),
            testID: "profile-control-search-input",
          }
        : undefined,
    }),
    [handleEditProfiles, hasRows, onEditProfiles, t],
  );

  const triggerStyle = useCallback(
    ({ pressed, hovered }: PressableStateCallbackType) => [
      styles.toolbarControl,
      !showLabel && styles.toolbarIconOnly,
      hovered && styles.hovered,
      (pressed || open) && styles.pressed,
      disabled && styles.disabled,
    ],
    [disabled, open, showLabel],
  );

  if (!activeProfile) {
    return null;
  }

  const tooltipLabel = showLabel
    ? t(getAgentControlHintKey("profile"))
    : `${t("agentControls.profile.title")}: ${activeProfile.name}`;

  return (
    <>
      <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild triggerRefProp="ref">
          <ComboboxTrigger
            ref={anchorRef}
            collapsable={false}
            disabled={isDisabled}
            onPress={handlePress}
            style={triggerStyle}
            accessibilityRole="button"
            accessibilityLabel={t("agentControls.profile.selectWithValue", {
              value: activeProfile.name,
            })}
            testID="profile-control"
            chevron={showCaret ? undefined : null}
          >
            <ComposerToolbarGlyph role={glyphRole}>
              <AgentProfileGlyph
                icon={activeProfile.icon}
                color={activeProfile.color}
                provider={provider}
                serverId={serverId}
                size={glyph.size}
                strokeWidth={glyph.strokeWidth}
                tone={glyph.tone}
              />
            </ComposerToolbarGlyph>
            {showLabel ? (
              <Text
                style={[
                  styles.toolbarValue,
                  presentation.foldControls && styles.compactToolbarValue,
                ]}
                numberOfLines={1}
                ellipsizeMode="tail"
                testID="profile-control-label"
              >
                {activeProfile.name}
              </Text>
            ) : null}
          </ComboboxTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" align="center" offset={8}>
          <ControlTooltipHint label={tooltipLabel} />
        </TooltipContent>
      </Tooltip>
      {canOpen ? (
        <Combobox
          options={options}
          value={activeProfile.id}
          onSelect={handleSelect}
          open={open}
          onOpenChange={handleOpenChange}
          anchorRef={anchorRef}
          desktopPlacement="top-start"
          desktopMinWidth={360}
          emptyText={t("agentControls.profile.empty")}
          header={sheetHeader}
          renderOption={renderOption}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  toolbarControl: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    ...toolbarContentSlot(),
    borderRadius: theme.borderRadius.full,
    backgroundColor: "transparent",
  },
  toolbarIconOnly: {
    ...toolbarSlot(),
    flexShrink: 0,
    paddingHorizontal: 0,
    justifyContent: "center",
  },
  toolbarValue: {
    maxWidth: 180,
    minWidth: 0,
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  compactToolbarValue: {
    maxWidth: 96,
  },
  hovered: {
    backgroundColor: theme.colors.surface2,
  },
  pressed: {
    backgroundColor: theme.colors.surface2,
  },
  disabled: {
    opacity: 0.5,
  },
}));
