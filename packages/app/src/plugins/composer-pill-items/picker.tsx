import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { SettingsSelect } from "@/components/settings";
import { useAppSettings, type SubagentsPillChoice } from "@/hooks/use-settings";
import { useInstalledPlugins } from "../registry";
import { subagentsPillOffers } from "./replacement";

/**
 * Settings → Chat row choosing which pill takes the subagents slot. Drawn only while some plugin
 * offers a replacement (`addComposerPillItem({ replaces: "subagents" })`), like the sidebar view
 * picker. A pick whose plugin is gone reads as Paseo's and says so.
 */
export function SubagentsPillPicker() {
  const { t } = useTranslation();
  const installed = useInstalledPlugins();
  const offers = useMemo(() => subagentsPillOffers(installed), [installed]);
  const { settings, updateSettings } = useAppSettings();
  const choice = settings.subagentsPill;
  const options = useMemo(
    () => [
      {
        value: "paseo" as SubagentsPillChoice,
        label: t("settings.appearance.subagentsPill.paseo"),
      },
      ...offers.map((offer) => ({
        value: offer.id as SubagentsPillChoice,
        label: offer.title,
      })),
    ],
    [offers, t],
  );
  const change = useCallback(
    (subagentsPill: SubagentsPillChoice) => void updateSettings({ subagentsPill }),
    [updateSettings],
  );
  if (offers.length === 0) return null;
  const missing = choice !== "paseo" && !offers.some((offer) => offer.id === choice);
  return (
    <SettingsSelect
      label={t("settings.appearance.subagentsPill.label")}
      hint={
        missing
          ? t("settings.appearance.subagentsPill.unavailable")
          : t("settings.appearance.subagentsPill.description")
      }
      value={missing ? "paseo" : choice}
      options={options}
      onValueChange={change}
    />
  );
}
