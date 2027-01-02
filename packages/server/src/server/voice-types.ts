export const VOICE_MODE_ACTIVE_ON_ANOTHER_DEVICE = "VOICE_MODE_ACTIVE_ON_ANOTHER_DEVICE";

/** Thrown when a different client session already holds voice mode for the agent. */
export class VoiceModeActiveOnAnotherDeviceError extends Error {
  readonly reasonCode = VOICE_MODE_ACTIVE_ON_ANOTHER_DEVICE;
  constructor() {
    super("Voice mode is active on another device");
    this.name = "VoiceModeActiveOnAnotherDeviceError";
  }
}

export type VoiceSpeakHandler = (params: {
  text: string;
  callerAgentId: string;
  signal?: AbortSignal;
}) => Promise<void>;

export interface VoiceCallerContext {
  childAgentDefaultLabels?: Record<string, string>;
  lockedCwd?: string;
  allowCustomCwd?: boolean;
  enableVoiceTools?: boolean;
}
