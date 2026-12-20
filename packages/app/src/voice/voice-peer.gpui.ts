import type { CreateVoicePeer } from "./harness-call";

export const supportsVoicePeer = false;
export const createVoicePeer: CreateVoicePeer = () => {
  throw new Error("Direct voice calls need a WebRTC client");
};
