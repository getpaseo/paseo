import type { StoreApi } from "zustand";
import type { MobilePanelSelection } from "@/stores/panel-store";

// Only a row that painted a press needs a new reset key after motion.
export function createPressReset(panel: StoreApi<MobilePanelSelection>) {
  let armed = false;
  let revision = 0;
  return {
    arm() {
      armed = true;
    },
    subscribe(notify: () => void) {
      return panel.subscribe((next, prev) => {
        if (!armed || next.revision === prev.revision) return;
        armed = false;
        revision = next.revision;
        notify();
      });
    },
    getSnapshot: () => revision,
  };
}
