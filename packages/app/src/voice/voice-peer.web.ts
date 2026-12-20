import type { CreateVoicePeer } from "./harness-call";
import { gatherDescription, REALTIME_EVENTS_CHANNEL } from "./webrtc";

export const supportsVoicePeer =
  typeof RTCPeerConnection !== "undefined" && typeof Audio !== "undefined";
export const createVoicePeer: CreateVoicePeer = (onState) => {
  const pc = new RTCPeerConnection();
  const audio = new Audio();
  audio.autoplay = true;
  const abort = new AbortController();
  let input: MediaStream | undefined;
  let muted = false;
  pc.addEventListener("connectionstatechange", () => onState(pc.connectionState));
  pc.addEventListener("track", ({ track }) => {
    if (track.kind !== "audio" || abort.signal.aborted) return;
    audio.srcObject = new MediaStream([track]);
    void audio.play().catch(() => onState("failed"));
    track.addEventListener("ended", () => onState("closed"));
  });
  return {
    async offer() {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Microphone access requires HTTPS or localhost");
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (abort.signal.aborted) {
        for (const track of stream.getTracks()) track.stop();
        throw new Error("Voice call stopped");
      }
      input = stream;
      for (const track of stream.getAudioTracks()) {
        track.enabled = !muted;
        track.addEventListener("ended", () => onState("closed"));
        pc.addTrack(track, stream);
      }
      pc.createDataChannel(REALTIME_EVENTS_CHANNEL);
      await pc.setLocalDescription(await pc.createOffer());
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
      for (const track of input?.getTracks() ?? []) track.stop();
      audio.pause();
      audio.srcObject = null;
      pc.close();
    },
  };
};
