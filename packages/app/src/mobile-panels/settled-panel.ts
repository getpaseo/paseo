import { createContext, useContext } from "react";
import { createStore, useStore } from "zustand";
import type { MobilePanelSelection, MobilePanelView } from "@/stores/panel-store";

export function createSettledPanelStore(selection: MobilePanelSelection) {
  return createStore<MobilePanelSelection>(() => selection);
}

export const SettledPanelContext = createContext(
  createSettledPanelStore({ target: "agent", revision: 0 }),
);

export function useIsMobilePanelActive(panel: MobilePanelView): boolean {
  return useStore(useContext(SettledPanelContext), (settled) => settled.target === panel);
}

export function useSettledMobilePanel(): MobilePanelSelection {
  return useStore(useContext(SettledPanelContext));
}
