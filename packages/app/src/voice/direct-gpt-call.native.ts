import { Platform } from "react-native";
import { setAudioModeAsync } from "expo-audio";
import { mediaDevices, RTCPeerConnection, type MediaStreamTrack } from "react-native-webrtc";
import { createVoicePlaybackGate } from "./gpt-voice-playback";
import type { DirectGptCall } from "./direct-gpt-call";

export function createDirectGptCall(
  onDisconnect: () => void,
  onTranscript: (payload: string) => void,
): DirectGptCall {
  const peer = new RTCPeerConnection();
  const channel = peer.createDataChannel("oai-events");
  const remoteTracks = new Set<MediaStreamTrack>();
  const playback = createVoicePlaybackGate((enabled) => {
    for (const track of remoteTracks) track.enabled = enabled;
  });
  peer.addEventListener("track", ({ track }) => {
    if (track?.kind !== "audio") return;
    remoteTracks.add(track);
    track.enabled = playback.isOutputEnabled();
  });
  let stopTracks: (() => void) | undefined;
  let setMuted: ((muted: boolean) => void) | undefined;
  let closed = false;
  let connected = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (channel.readyState === "open") channel.send(JSON.stringify({ type: "session.close" }));
    channel.close();
    stopTracks?.();
    peer.close();
    if (Platform.OS === "ios")
      void setAudioModeAsync({ allowsRecording: false }).catch(() => undefined);
  };
  peer.addEventListener("connectionstatechange", () => {
    if (!closed && connected && peer.connectionState === "failed") onDisconnect();
  });
  channel.addEventListener("message", ({ data }) => {
    if (closed || typeof data !== "string") return;
    onTranscript(data);
    try {
      const event = JSON.parse(data);
      if (event && typeof event === "object") playback.receive(event);
    } catch {
      // Ignore malformed data-channel events.
    }
  });
  channel.addEventListener("close", () => {
    if (!closed && connected) onDisconnect();
  });
  return {
    close,
    interrupt: playback.interrupt,
    setMuted(muted) {
      setMuted?.(muted);
    },
    async connect(exchange) {
      if (Platform.OS === "ios")
        await setAudioModeAsync({
          allowsRecording: true,
          playsInSilentMode: true,
          shouldRouteThroughEarpiece: false,
        });
      if (closed) throw new Error("GPT voice call ended.");
      const stream = await mediaDevices.getUserMedia({ audio: true, video: false });
      stopTracks = () => stream.release();
      setMuted = (muted) => {
        for (const track of stream.getAudioTracks()) track.enabled = !muted;
      };
      if (closed) {
        stopTracks();
        throw new Error("GPT voice call ended.");
      }
      for (const track of stream.getAudioTracks()) peer.addTrack(track, stream);
      const offer = await peer.createOffer({});
      await peer.setLocalDescription(offer);
      if (!offer.sdp) throw new Error("Could not create a GPT voice offer.");
      const answer = await exchange(offer.sdp);
      if (closed) throw new Error("GPT voice call ended.");
      if (!answer) throw new Error("This host did not negotiate direct GPT voice.");
      await peer.setRemoteDescription({ type: "answer", sdp: answer });
      if (channel.readyState !== "open") {
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            clearTimeout(timeout);
            channel.removeEventListener("open", open);
            channel.removeEventListener("close", fail);
          };
          const open = () => {
            cleanup();
            resolve();
          };
          const fail = () => {
            cleanup();
            reject(new Error("GPT voice could not establish a direct audio connection."));
          };
          const timeout = setTimeout(fail, 10000);
          channel.addEventListener("open", open);
          channel.addEventListener("close", fail);
          if (closed || channel.readyState === "closed") fail();
        });
      }
      connected = true;
    },
  };
}
