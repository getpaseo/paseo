import { NOOP_OUTPUT_MUTE_LEASE } from "./output-mute-desired";
import type { OutputMute } from "./output-mute.types";

export type { OutputMute, OutputMuteLease } from "./output-mute.types";

export const outputMute: OutputMute = {
  isSupported: false,
  acquire: () => NOOP_OUTPUT_MUTE_LEASE,
};
