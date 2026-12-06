import type {
  DesktopWindowChromeHost,
  DesktopWindowChromeSnapshot,
} from "./window-chrome-host.types";

export type {
  DesktopWindowChromeHost,
  DesktopWindowChromeSnapshot,
  DesktopWindowChromeUpdate,
} from "./window-chrome-host.types";

const NOOP_SNAPSHOT: DesktopWindowChromeSnapshot = {
  mode: null,
  isFullscreen: false,
  isMaximized: false,
};

const noopAsync = async (): Promise<void> => {};
const noopUnsubscribe = (): void => {};

export const desktopWindowChromeHost: DesktopWindowChromeHost = {
  getSnapshot: () => NOOP_SNAPSHOT,
  subscribe: () => noopUnsubscribe,
  minimize: noopAsync,
  toggleMaximize: noopAsync,
  close: noopAsync,
  setFullscreen: noopAsync,
  updateChrome: noopAsync,
};
