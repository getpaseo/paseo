import { useCallback, useMemo } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import {
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@/components/settings";
import { isNative } from "@/constants/platform";
import { useAppSettings, type AgentTabLayout, type ChatDisplay } from "@/hooks/use-settings";

const CHAT_DISPLAYS: readonly ChatDisplay[] = ["full", "collapseToolCalls", "collapseTurns"];
const AGENT_TAB_LAYOUTS: readonly AgentTabLayout[] = ["horizontal", "vertical"];

export function ChatSection() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();

  const chatDisplayOptions = useMemo(
    () =>
      CHAT_DISPLAYS.map((value) => ({
        value,
        label: t(`settings.general.chatDisplay.options.${value}`),
      })),
    [t],
  );

  const changeChatDisplay = useCallback(
    (chatDisplay: ChatDisplay) => void updateSettings({ chatDisplay }),
    [updateSettings],
  );
  const changeAutoExpandReasoning = useCallback(
    (autoExpandReasoning: boolean) => void updateSettings({ autoExpandReasoning }),
    [updateSettings],
  );
  const changeChatOutline = useCallback(
    (chatOutlineEnabled: boolean) => void updateSettings({ chatOutlineEnabled }),
    [updateSettings],
  );
  const agentTabLayoutOptions = useMemo(
    () =>
      AGENT_TAB_LAYOUTS.map((value) => ({
        value,
        label: t(`settings.general.agentTabLayout.options.${value}`),
      })),
    [t],
  );
  const changeAgentTabLayout = useCallback(
    (agentTabLayout: AgentTabLayout) => void updateSettings({ agentTabLayout }),
    [updateSettings],
  );

  return (
    <View>
      <SettingsSection title={t("settings.appearance.detailLevel.title")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.general.autoExpandReasoning.label")}
            hint={t("settings.general.autoExpandReasoning.description")}
            value={settings.autoExpandReasoning}
            onValueChange={changeAutoExpandReasoning}
          />
          <SettingsSelect
            label={t("settings.general.chatDisplay.label")}
            hint={t("settings.general.chatDisplay.description")}
            value={settings.chatDisplay}
            options={chatDisplayOptions}
            onValueChange={changeChatDisplay}
          />
          {isNative ? null : (
            <>
              <SettingsSwitch
                label={t("settings.appearance.chatOutline.title")}
                hint={t("settings.appearance.chatOutline.description")}
                value={settings.chatOutlineEnabled}
                onValueChange={changeChatOutline}
              />
              <SettingsSelect
                label={t("settings.general.agentTabLayout.label")}
                hint={t("settings.general.agentTabLayout.description")}
                value={settings.agentTabLayout}
                options={agentTabLayoutOptions}
                onValueChange={changeAgentTabLayout}
              />
            </>
          )}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
