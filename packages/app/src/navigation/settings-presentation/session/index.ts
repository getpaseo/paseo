import { usePanelStore } from "@/stores/panel-store";
import { createSettingsPresentation, type SettingsSidebarCloseDecision } from "../model";

/** @package */
export const settingsPresentation = createSettingsPresentation();
export const beginSettingsSidebarVisit = settingsPresentation.beginSidebarVisit;
export const clearSettingsSidebarVisit = settingsPresentation.clearSidebarReturn;

export function requestSettingsSidebarClose(): SettingsSidebarCloseDecision {
  return settingsPresentation.beginSidebarClose({
    panel: usePanelStore.getState().mobilePanel,
    openSidebar: () => {
      usePanelStore.getState().showMobileAgentList();
      return usePanelStore.getState().mobilePanel.revision;
    },
  });
}
