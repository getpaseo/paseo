import type { HarnessVoiceTransport } from "@getpaseo/protocol/messages";

// Both harnesses require the realtime events channel in the initial SDP.
// Their own sideband handles tool calls, transcripts and agent handoffs.
export const REALTIME_EVENTS_CHANNEL = "oai-events";

interface GatheringPeer {
  iceGatheringState: string;
  localDescription: { sdp: string } | null;
  addEventListener(type: "icegatheringstatechange", listener: () => void): void;
  removeEventListener(type: "icegatheringstatechange", listener: () => void): void;
}

// Negotiate once. There is no subsequent trickle-ICE channel through the daemon.
export async function gatherDescription(
  peer: GatheringPeer,
  signal: AbortSignal,
): Promise<HarnessVoiceTransport> {
  if (!signal.aborted && peer.iceGatheringState !== "complete") {
    let complete!: () => void;
    const ready = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const check = () => {
      if (peer.iceGatheringState === "complete") complete();
    };
    const deadline = setTimeout(complete, 2_000);
    signal.addEventListener("abort", complete);
    peer.addEventListener("icegatheringstatechange", check);
    await ready;
    clearTimeout(deadline);
    peer.removeEventListener("icegatheringstatechange", check);
    signal.removeEventListener("abort", complete);
  }
  if (signal.aborted) throw new Error("Voice call stopped");
  const sdp = peer.localDescription?.sdp;
  if (!sdp) throw new Error("Could not create the voice call offer");
  return { type: "webrtc", sdp };
}
