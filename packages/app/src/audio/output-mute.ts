import type { OutputMute } from "./output-mute.types";

export type { OutputMute } from "./output-mute.types";

export const outputMute: OutputMute = {
  isSupported: false,
  async mute() {},
  async restore() {},
};
