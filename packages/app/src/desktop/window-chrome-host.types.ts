import type { DesktopWindowChromeMode, DesktopWindowChromeUpdate } from "@/desktop/host";

export type { DesktopWindowChromeUpdate } from "@/desktop/host";

export interface DesktopWindowChromeSnapshot {
  mode: DesktopWindowChromeMode | null;
  isFullscreen: boolean;
  isMaximized: boolean;
}

export interface DesktopWindowChromeHost {
  getSnapshot(): DesktopWindowChromeSnapshot;
  subscribe(listener: () => void): () => void;
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  setFullscreen(fullscreen: boolean): Promise<void>;
  updateChrome(update: DesktopWindowChromeUpdate): Promise<void>;
}
