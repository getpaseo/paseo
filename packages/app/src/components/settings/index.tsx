import {
  useCallback,
  useImperativeHandle,
  useMemo,
  useRef,
  Children,
  isValidElement,
  type ReactNode,
} from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { AppearanceText as Text } from "@/appearance/text";
import type {
  SettingsRowProps,
  SettingsSwitchProps,
  SettingsSelectProps,
  SettingsInputProps,
  SettingsActionProps,
} from "@getpaseo/plugin/client/ui";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { DropdownTrigger, DropdownTriggerView } from "@/components/ui/dropdown-trigger";
import {
  SelectField,
  type SelectCustomValueProps,
  type SelectFieldOption,
  type SelectFieldTriggerProps,
} from "@/components/ui/select-field";
import { settingsStyles } from "@/styles/settings";
import { ICON_SIZE } from "@/styles/theme";
import { ControlSizeProvider } from "@/components/ui/control-size";
import { ExternalLink, type ExternalLinkProps } from "@/components/ui/external-link";
import { useSettingsRowLayout, type SettingsRowLayout } from "./row-density";
import { SeparateSettingsCards, useIsNestedCard } from "./nested-cards";
import { CardCorners, RowCornersSlot } from "./row-corners";
import { RowHintLine, type SettingsRowHintStatus } from "./row-header";
import { SettingsRowTitle } from "./row-label";
import { SettingsRowMenu } from "./row-menu";
export { NestedSettingsCards, SeparateSettingsCards, SettingsCardHeader } from "./nested-cards";
export { SettingsRowChildren } from "./row-children";
export { SettingsGroup } from "./headings/settings-group";
export { SettingsHeadingText } from "./headings/settings-heading-text";
export { SettingsSection } from "./headings/settings-section";
export { SettingsChoiceRow } from "./choice-row";
export { SettingsCollapsibleRow } from "./collapsible-row";
export { SettingsDetailRow } from "./detail-row";
export { SettingsItemRow } from "./item-row";
export { RowHintLine, type SettingsRowHintStatus } from "./row-header";
export { SettingsAddRow } from "./add-row";
export { SettingsRowMenu } from "./row-menu";
export { SettingsIconButton, SettingsIconButtons } from "./icon-button";
export type { SettingsRowHeaderMenu } from "./row-header-menu";
export { SettingsBackLink, SettingsDetailHeader } from "./detail-header";
export { SettingsInfoTip } from "./headings/settings-info-tip";
export { ListSettingsRows, MenuSettingsRows } from "./row-density";

export type SettingsRowControlLayout = "intrinsic" | "fill" | "stacked";

/**
 * What app screens can add to a plugin-facing row: an accessory beside the label, such as an info
 * tip, an icon before the label, and links to pages outside the app under the hint.
 */
interface AppRowExtras {
  labelAccessory?: ReactNode;
  /** An icon before the label, such as the thing the row is about. */
  leading?: ReactNode;
  /** Pages outside the app that help with this row, drawn under the hint as "Label ↗". */
  links?: readonly SettingsRowLink[];
  /**
   * How the trailing control participates in adaptive wrapping:
   * - `"intrinsic"` (default): keeps its content width inline and when wrapped.
   * - `"fill"`: holds a compact inline width via a 999:1 flex ratio with the label and stretches
   *   to 100% of the row's inner width when wrapped onto a second line (for text inputs).
   * - `"stacked"`: always takes its own line under the label, at the row's full inner width (for
   *   values too long to read beside it, with their actions).
   */
  controlLayout?: SettingsRowControlLayout;
  /** Marks a text hint as work under way, a fault, or a value still loading. */
  hintStatus?: SettingsRowHintStatus;
  errorTestID?: string;
}

export type SettingsRowLink = Pick<
  ExternalLinkProps,
  "href" | "label" | "accessibilityLabel" | "testID"
>;

interface AppSettingsRowProps extends Omit<SettingsRowProps, "label" | "hint">, AppRowExtras {
  label?: string;
  hint?: ReactNode;
}

export function SettingsCard({ children, testID }: { children: ReactNode; testID?: string }) {
  const nested = useIsNestedCard();
  const rows = Children.toArray(children).map((child, index, all) => (
    <View
      key={isValidElement(child) ? child.key : index}
      style={index ? settingsStyles.rowBorder : undefined}
    >
      <RowCornersSlot first={index === 0} last={index === all.length - 1}>
        {child}
      </RowCornersSlot>
    </View>
  ));
  return (
    <View style={nested ? styles.nestedCard : settingsStyles.card} testID={testID}>
      {nested ? (
        <SeparateSettingsCards>{rows}</SeparateSettingsCards>
      ) : (
        <CardCorners>{rows}</CardCorners>
      )}
    </View>
  );
}

export function SettingsRow({
  label,
  leading,
  labelAccessory,
  hint,
  hintStatus,
  links,
  error,
  errorTestID,
  controlLayout = "intrinsic",
  children,
  testID,
}: AppSettingsRowProps) {
  const layout = useSettingsRowLayout();
  const hasLinks = links !== undefined && links.length > 0;
  const hasSubtext = Boolean(hint || hintStatus || hasLinks || error);
  // A plugin may put a row beside its cards.
  const looseInCard = useIsNestedCard();
  const rowStyle = useMemo(
    () => [layout.row, styles.adaptiveRow, looseInCard && styles.fullBleed],
    [layout, looseInCard],
  );
  const leadStyle = useMemo(
    () => [styles.lead, hasSubtext ? styles.leadHinted : styles.leadPlain],
    [hasSubtext],
  );
  const hintStyle = useMemo(
    () => (label ? layout.hint : [layout.hint, styles.hintOnly]),
    [label, layout],
  );
  const controlStyle = {
    intrinsic: styles.control,
    fill: styles.controlFluid,
    stacked: styles.controlStacked,
  }[controlLayout];
  const errorLine = error ? (
    <Text accessibilityRole="alert" style={settingsStyles.rowError} testID={errorTestID}>
      {error}
    </Text>
  ) : null;

  return (
    <View style={rowStyle} testID={testID}>
      <View style={leadStyle}>
        {leading ? <View style={styles.leading}>{leading}</View> : null}
        <View style={styles.labelColumn}>
          {label ? <SettingsRowTitle label={label} accessory={labelAccessory} /> : null}
          <RowHint hint={hint} status={hintStatus} hintStyle={hintStyle} />
          {hasLinks ? (
            <View style={styles.links}>
              {links.map((link) => (
                <ExternalLink key={link.href} {...link} />
              ))}
            </View>
          ) : null}
          {errorLine}
        </View>
      </View>
      {children ? (
        <View style={controlStyle}>
          <ControlSizeProvider size={layout.controlSize}>{children}</ControlSizeProvider>
        </View>
      ) : null}
    </View>
  );
}

function RowHint({
  hint,
  status,
  hintStyle,
}: {
  hint: ReactNode;
  status: SettingsRowHintStatus | undefined;
  hintStyle: SettingsRowLayout["hint"];
}) {
  if (status && (typeof hint === "string" || hint === undefined)) {
    return <RowHintLine hint={hint} status={status} hintStyle={hintStyle} wraps />;
  }
  return typeof hint === "string" ? <Text style={hintStyle}>{hint}</Text> : hint;
}

/** Actions on what a switch row turns on, in a kebab menu before the switch. */
export interface SettingsSwitchMenu {
  /** Names the menu for assistive tech and the tooltip, such as "OAuth actions". */
  label: string;
  /** `DropdownMenuItem`s. */
  items: ReactNode;
  testID?: string;
}

/** A switch row. App screens may pass `null` while the value is not known yet; see `Switch`. */
export function SettingsSwitch({
  value,
  onValueChange,
  disabled,
  menu,
  ...row
}: Omit<SettingsSwitchProps, "onValueChange" | "value"> &
  Partial<Pick<SettingsSwitchProps, "onValueChange">> &
  AppRowExtras & { value: boolean | null; menu?: SettingsSwitchMenu }) {
  const control = (
    <Switch
      value={value}
      onValueChange={onValueChange}
      disabled={disabled}
      accessibilityLabel={row.label}
    />
  );
  if (!menu) {
    return <SettingsRow {...row}>{control}</SettingsRow>;
  }
  // The switch keeps the trailing rail, so it lines up with the switches in the rows around it.
  return (
    <SettingsRow {...row}>
      <View style={styles.switchWithMenu}>
        <SettingsRowMenu label={menu.label} placement="beforeControl" testID={menu.testID}>
          {menu.items}
        </SettingsRowMenu>
        {control}
      </View>
    </SettingsRow>
  );
}

type AppSettingsOption<Value extends string> = SettingsSelectProps<Value>["options"][number] & {
  disabled?: boolean;
};

function SettingsOption<Value extends string>({
  option,
  selected,
  onValueChange,
}: {
  option: AppSettingsOption<Value>;
  selected: boolean;
  onValueChange(value: Value): void;
}) {
  const select = useCallback(() => onValueChange(option.value), [onValueChange, option.value]);
  return (
    <DropdownMenuItem selected={selected} onSelect={select} disabled={option.disabled}>
      {option.label}
    </DropdownMenuItem>
  );
}

export function SettingsSelect<Value extends string>({
  value,
  options,
  onValueChange,
  disabled,
  placeholder,
  searchable = false,
  searchPlaceholder,
  allowCustomValue,
  customValuePrefix,
  onCustomValue,
  emptyText,
  ...row
}: Omit<SettingsSelectProps<Value>, "value" | "options"> &
  AppRowExtras & {
    options: readonly AppSettingsOption<Value>[];
    /** Undefined while nothing is chosen, which no option stands for. */
    value: Value | undefined;
    placeholder?: string;
    searchable?: boolean;
    searchPlaceholder?: string;
    emptyText?: string;
  } & SelectCustomValueProps<(value: string) => void>) {
  const { t } = useTranslation();
  const selectedLabel =
    options.find((option) => option.value === value)?.label ?? value ?? placeholder ?? "";
  const accessibilityLabel = `${row.label}: ${selectedLabel}`;
  const selectOptions = useMemo<SelectFieldOption<Value>[]>(
    () =>
      options.map((option) => ({
        id: option.value,
        value: option.value,
        label: option.label,
      })),
    [options],
  );
  const handleSelectChange = useCallback(
    (nextValue: Value) => {
      onValueChange(nextValue);
    },
    [onValueChange],
  );
  const renderTrigger = useCallback(
    (triggerProps: SelectFieldTriggerProps) => (
      <DropdownTriggerView
        disabled={triggerProps.disabled}
        hovered={triggerProps.hovered}
        open={triggerProps.open}
        pressed={triggerProps.pressed}
      >
        {triggerProps.display?.label ?? triggerProps.placeholder}
      </DropdownTriggerView>
    ),
    [],
  );
  const selectedDisplay = useMemo(
    () => (value !== undefined || placeholder ? { label: selectedLabel } : null),
    [placeholder, selectedLabel, value],
  );
  const customValueProps: SelectCustomValueProps<(value: string) => void> = allowCustomValue
    ? { allowCustomValue: true, customValuePrefix, onCustomValue }
    : { allowCustomValue: false };
  const control =
    searchable || allowCustomValue ? (
      <SelectField<Value>
        field={false}
        label={row.label}
        value={value ?? null}
        selectedDisplay={selectedDisplay}
        options={selectOptions}
        onChange={handleSelectChange}
        placeholder={placeholder ?? ""}
        emptyText={emptyText ?? t("common.empty.noOptionsMatchSearch")}
        disabled={disabled}
        searchable={searchable}
        searchPlaceholder={searchPlaceholder}
        desktopPlacement="bottom-end"
        desktopMinWidth={220}
        triggerAccessibilityLabel={accessibilityLabel}
        renderTrigger={renderTrigger}
        {...customValueProps}
      />
    ) : (
      <DropdownMenu>
        <DropdownTrigger
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
        >
          {selectedLabel}
        </DropdownTrigger>
        <DropdownMenuContent side="bottom" align="end" width={220} scrollable>
          {options.map((option) => (
            <SettingsOption
              key={option.value}
              option={option}
              selected={option.value === value}
              onValueChange={onValueChange}
            />
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  return <SettingsRow {...row}>{control}</SettingsRow>;
}

export function SettingsInput({
  initialValue,
  onChangeText,
  onSubmitEditing,
  placeholder,
  disabled,
  secureTextEntry,
  trailing,
  ref,
  ...row
}: SettingsInputProps & AppRowExtras & { onSubmitEditing?: () => void; trailing?: ReactNode }) {
  const input = useRef<EditingTextInputHandle>(null);
  useImperativeHandle(
    ref,
    () => ({
      focus: () => input.current?.focus(),
      blur: () => input.current?.blur(),
      getText: () => input.current?.getText() ?? "",
      replaceText: (text) => input.current?.replaceText(text),
    }),
    [],
  );
  return (
    <SettingsRow controlLayout="fill" {...row}>
      <FormTextInput
        ref={input}
        initialValue={initialValue}
        onChangeText={onChangeText}
        onSubmitEditing={onSubmitEditing}
        placeholder={placeholder}
        editable={!disabled}
        secureTextEntry={secureTextEntry}
        trailing={trailing}
        accessibilityLabel={row.label}
      />
    </SettingsRow>
  );
}

export function SettingsAction({
  actionLabel,
  onPress,
  disabled,
  ...row
}: SettingsActionProps & AppRowExtras) {
  return (
    <SettingsRow {...row}>
      <Button variant="outline" onPress={onPress} disabled={disabled}>
        {actionLabel}
      </Button>
    </SettingsRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  // In a card inside another, rows reach the edges of the one around them, past its inset.
  fullBleed: { marginHorizontal: -theme.spacing[4] },
  nestedCard: { marginHorizontal: -theme.spacing[4], marginBottom: -theme.spacing[2] },
  switchWithMenu: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  // Pure Yoga/CSS Flexbox wrapping driven by content and control geometry (no viewport breakpoints,
  // no onLayout measurement loops). Gaps replace label margins so wrapped rows stay aligned to both
  // card rails.
  adaptiveRow: {
    flexWrap: "wrap",
    // Center single-line rows shorter than `minHeight` (such as device rows with no action button).
    alignContent: "center",
    columnGap: theme.spacing[3],
    rowGap: theme.spacing[3],
  },
  // Atomic [leading, labelColumn] group so a leading icon never splits from its label on wrap.
  // `flexGrow: 999` vs `controlFluid`'s `flexGrow: 1` keeps inline fluid inputs at their basis
  // width on wide cards while allowing wrapped fluid inputs to fill 100% of line 2.
  lead: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    flexGrow: 999,
    flexShrink: 1,
    minWidth: 0,
  },
  leadPlain: { flexBasis: 100 },
  leadHinted: { flexBasis: 120 },
  // The same leading slot as `SettingsRowHeader`, so icons and labels share rails across row kinds.
  leading: {
    minWidth: ICON_SIZE.lg,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  labelColumn: { flexGrow: 1, flexShrink: 1, minWidth: 0 },
  hintOnly: { marginTop: 0 },
  links: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "flex-start",
    columnGap: theme.spacing[3],
    rowGap: theme.spacing[1],
    marginTop: theme.spacing[1],
  },
  control: { flexGrow: 0, flexShrink: 1, minWidth: 0, maxWidth: "100%" },
  controlFluid: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 240,
    minWidth: 0,
    maxWidth: "100%",
  },
  controlStacked: { flexGrow: 1, flexBasis: "100%", minWidth: 0 },
}));
