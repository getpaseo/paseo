import type { TFunction } from "i18next";
import { useCallback, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  SettingsItemRow,
  type SettingsRowHeaderMenu,
  type SettingsRowHintStatus,
} from "@/components/settings";
import { Switch } from "@/components/ui/switch";
import { describeBlocker } from "./blocker";
import { rowHasSwitch, type RowSummary } from "./row-summary";

export interface ProviderRowProps {
  provider: string;
  label: string;
  icon: ReactNode;
  summary: RowSummary;
  enabled: boolean;
  /** The Enabled switch cannot be used: it is being saved, or the provider removed. */
  busy: boolean;
  /** A Check again asked for from this row is running. */
  checking: boolean;
  /** The provider's actions, the same as on its page. */
  menu: SettingsRowHeaderMenu | undefined;
  /** This provider's page is open beside the list. */
  selected?: boolean;
  /** Set when the row can be dragged to another place in the list. */
  reorder?: { dragging: boolean };
  onOpen: (provider: string) => void;
  onToggle: (enabled: boolean) => void;
}

/**
 * One provider in the list: its icon and name, a line saying how it is, its ⋮ menu, the Enabled
 * switch when there is something to switch, and the chevron to its detail.
 */
export function ProviderRow({
  provider,
  label,
  icon,
  summary,
  enabled,
  busy,
  checking,
  menu,
  selected = false,
  reorder,
  onOpen,
  onToggle,
}: ProviderRowProps) {
  const { t } = useTranslation();
  const handleOpen = useCallback(() => onOpen(provider), [onOpen, provider]);
  const hint: ReturnType<typeof describeRowSummary> = checking
    ? { text: t("settings.providers.installation.checking"), mark: "busy" }
    : describeRowSummary(summary, t);
  const hasSwitch = rowHasSwitch(summary);
  // A row with nothing to switch keeps the switch's place, so its menu lines up with the others.
  const toggle = useMemo(
    () => (
      <Switch
        value={hasSwitch ? enabled : null}
        onValueChange={onToggle}
        disabled={busy}
        accessibilityLabel={t("settings.providers.enableProvider", { name: label })}
      />
    ),
    [busy, enabled, hasSwitch, label, onToggle, t],
  );
  const handle = useMemo(
    () =>
      reorder && {
        label: t("settings.providers.reorderProvider", { name: label }),
        dragging: reorder.dragging,
      },
    [label, reorder, t],
  );
  return (
    <SettingsItemRow
      leading={icon}
      label={label}
      hint={hint.text}
      hintStatus={hint.mark}
      control={toggle}
      menu={menu}
      handle={handle}
      accessibilityLabel={t("settings.providers.providerDetails", { name: label })}
      onPress={handleOpen}
      selected={selected}
      testID={`provider-row-${provider}`}
    />
  );
}

function describeRowSummary(
  summary: RowSummary,
  t: TFunction,
): { text: string | undefined; mark: SettingsRowHintStatus | undefined } {
  switch (summary.kind) {
    case "pending":
      return { text: undefined, mark: "pending" };
    case "ready": {
      const models =
        summary.models === 1
          ? t("settings.providers.models.one")
          : t("settings.providers.models.many", { count: summary.models });
      const parts = [summary.version, summary.models > 0 ? models : null].filter(Boolean);
      return {
        text: parts.length ? parts.join(" · ") : t("settings.providers.statuses.available"),
        mark: undefined,
      };
    }
    case "updateAvailable":
      return {
        // Status first: a narrow row cuts the end of the line.
        text: [t("settings.providers.installation.updateAvailable"), summary.version]
          .filter(Boolean)
          .join(" · "),
        mark: undefined,
      };
    case "updating":
      return {
        text: summary.target
          ? t("settings.providers.list.updatingTo", { version: summary.target })
          : t("settings.providers.installation.updating"),
        mark: "busy",
      };
    case "failing":
      return {
        text: summary.message ?? t("settings.providers.diagnostic.unknownError"),
        mark: "error",
      };
    case "secretRequired":
    case "notInstalled":
    case "disabled":
      return describeBlocker(summary, t);
  }
}
