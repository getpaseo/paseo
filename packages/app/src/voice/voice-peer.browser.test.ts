import { expect, test, vi } from "vitest";
import { gatherDescription } from "./webrtc";
import { createVoicePeer } from "./voice-peer.web";

test("hang-up during a microphone prompt releases a late stream", async () => {
  const audio = new AudioContext();
  const stream = audio.createMediaStreamDestination().stream;
  const permission = Promise.withResolvers<MediaStream>();
  const capture = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockReturnValue(permission.promise);
  const client = createVoicePeer(() => {});
  try {
    const pending = client.offer();
    client.close();
    permission.resolve(stream);
    await expect(pending).rejects.toThrow(/stopped/);
    expect(stream.getAudioTracks()[0]?.readyState).toBe("ended");
  } finally {
    capture.mockRestore();
    await audio.close();
  }
});

test("direct voice negotiates bidirectional Opus and a data channel with a real peer", async () => {
  // Use synthetic tracks so the test never requests microphone permission.
  const audio = new AudioContext();
  const input = audio.createMediaStreamDestination().stream;
  const output = audio.createMediaStreamDestination().stream;
  const capture = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue(input);
  const remote = new RTCPeerConnection();
  const states: string[] = [];
  const client = createVoicePeer((state) => states.push(state));
  const channels: string[] = [];
  remote.addEventListener("datachannel", ({ channel }) => channels.push(channel.label));
  try {
    const { sdp } = await client.offer();
    expect(sdp).toMatch(/opus\/48000/i);
    expect(sdp).toContain("a=sendrecv");
    await remote.setRemoteDescription({ type: "offer", sdp });
    remote.addTrack(output.getAudioTracks()[0]!, output);
    await remote.setLocalDescription(await remote.createAnswer());
    await client.accept(await gatherDescription(remote, new AbortController().signal));
    await expect.poll(() => channels, { timeout: 5_000 }).toContain("oai-events");
    expect(states).toContain("connected");
    expect(remote.getTransceivers()[0]?.currentDirection).toBe("sendrecv");
    client.setMuted(true);
    expect(input.getAudioTracks()[0]?.enabled).toBe(false);
    client.setMuted(false);
    expect(input.getAudioTracks()[0]?.enabled).toBe(true);
  } finally {
    capture.mockRestore();
    client.close();
    remote.close();
    for (const track of output.getTracks()) track.stop();
    await audio.close();
  }
  expect(input.getAudioTracks()[0]?.readyState).toBe("ended");
});
