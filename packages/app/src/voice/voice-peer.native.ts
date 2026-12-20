import { setAudioModeAsync } from "expo-audio";
import { NativeModules, Platform } from "react-native";
import type { MediaStream } from "react-native-webrtc";
import type { CreateVoicePeer } from "./harness-call";
import { gatherDescription, REALTIME_EVENTS_CHANNEL } from "./webrtc";

export const supportsVoicePeer = Boolean(NativeModules.WebRTCModule);

export const createVoicePeer: CreateVoicePeer = (onState) => {
  // Keep the rest of the app available on builds without the native module.
  const { mediaDevices, RTCPeerConnection } =
    require("react-native-webrtc") as typeof import("react-native-webrtc");
  const pc = new RTCPeerConnection();
  const abort = new AbortController();
  let input: MediaStream | undefined;
  let muted = false;
  pc.addEventListener("connectionstatechange", () => onState(pc.connectionState));
  return {
    async offer() {
      if (Platform.OS === "ios") {
        await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
        if (abort.signal.aborted) throw new Error("Voice call stopped");
      }
      const stream = await mediaDevices.getUserMedia({ audio: true, video: false });
      if (abort.signal.aborted) {
        stream.release();
        throw new Error("Voice call stopped");
      }
      input = stream;
      for (const track of stream.getAudioTracks()) {
        track.enabled = !muted;
        track.addEventListener("ended", () => onState("closed"));
        pc.addTrack(track, stream);
      }
      pc.createDataChannel(REALTIME_EVENTS_CHANNEL);
      await pc.setLocalDescription(await pc.createOffer({}));
      return gatherDescription(pc, abort.signal);
    },
    async accept({ sdp }) {
      await pc.setRemoteDescription({ type: "answer", sdp });
    },
    setMuted(value) {
      muted = value;
      for (const track of input?.getAudioTracks() ?? []) track.enabled = !value;
    },
    close() {
      abort.abort();
      pc.close();
      input?.release();
      if (Platform.OS === "ios") {
        void setAudioModeAsync({ allowsRecording: false }).catch(() => undefined);
      }
    },
  };
};
