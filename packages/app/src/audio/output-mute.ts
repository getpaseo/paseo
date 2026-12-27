import type { OutputMute } from "./output-mute.types";

export type { OutputMute, OutputMuteLease } from "./output-mute.types";

export const outputMute: OutputMute = {
  isSupported: false,
  acquire: () => ({ release() {} }),
};
