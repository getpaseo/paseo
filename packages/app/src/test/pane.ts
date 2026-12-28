import type { ComponentProps } from "react";
import type { PaneCommands, PaneContextValue, PaneProvider } from "@/panels/pane-context";

export type TestPane = Omit<ComponentProps<typeof PaneProvider>, "children">;

export type TestPaneInput = Pick<PaneContextValue, "workspace" | "tabId"> &
  Pick<TestPane, "target" | "state" | "panelRevision"> & {
    commands?: Partial<PaneCommands>;
  };

const noop = () => {};

/** `PaneProvider` props for a panel rendered without a pane host. Commands do nothing unless given. */
export function testPane({
  workspace,
  tabId,
  commands,
  target,
  state,
  panelRevision,
}: TestPaneInput): TestPane {
  return {
    target,
    state,
    panelRevision,
    value: {
      workspace,
      tabId,
      paneId: "pane-1",
      host: "main",
      commands: {
        openTab: noop,
        openPreferredTarget: noop,
        closeCurrentTab: noop,
        retargetCurrentTab: noop,
        setCurrentTabState: noop,
        openFileInWorkspace: noop,
        openImportSheet: noop,
        ...commands,
      },
    },
  };
}
