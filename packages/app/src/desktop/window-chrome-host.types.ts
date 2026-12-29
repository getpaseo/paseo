import type { DesktopWindowChromeMode } from "@/desktop/host";

export interface DesktopWindowChromeSnapshot {
  mode: DesktopWindowChromeMode | null;
  isFullscreen: boolean;
  isMaximized: boolean;
}

export interface DesktopWindowChromeUpdate {
  backgroundColor?: string;
  appearance?: "light" | "dark" | "system";
  darkBackgroundColor?: string;
  lightBackgroundColor?: string;
  trafficLightOffsetY?: number;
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
