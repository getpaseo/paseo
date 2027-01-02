import { getPanelManifest } from "@/panels/panel-manifest";
import type {
  TabPresentationResolver,
  TabStripItem,
  TabStripProps,
} from "@/screens/workspace/tabs/tab-strip";

const NOOP = () => {};
const NO_MENU = () => null;

function EmptyIcon() {
  return null;
}

export function createTestTabStripItem(id: string, isActive: boolean): TabStripItem {
  return {
    tab: { key: id, tabId: id, kind: "new_tab", target: { kind: "new_tab" } },
    isActive,
    isClosing: false,
  };
}

export const DEFAULT_TEST_TAB_STRIP_PROPS = {
  onSelect: NOOP,
  onClose: NOOP,
  renderMenu: NO_MENU,
  renderNewTabMenu: NO_MENU,
  focusModeEnabled: false,
  onExitFocusMode: NOOP,
} satisfies Pick<
  TabStripProps,
  | "onSelect"
  | "onClose"
  | "renderMenu"
  | "renderNewTabMenu"
  | "focusModeEnabled"
  | "onExitFocusMode"
>;

export function createTestTabPresentationResolver(
  labels: Record<string, string> = {},
): TabPresentationResolver {
  return (tab, render) => {
    const label = labels[tab.tabId] ?? `Tab ${tab.tabId}`;
    return render(
      {
        key: tab.key,
        kind: tab.kind,
        label,
        subtitle: "",
        tooltip: label,
        modified: false,
        showCloseButton: getPanelManifest(tab.kind).showCloseButton,
        titleState: "ready",
        icon: EmptyIcon,
        statusBucket: null,
      },
      label,
    );
  };
}
