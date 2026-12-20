import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { HarnessVoiceEvent, HarnessVoiceTransport } from "@getpaseo/protocol/messages";

export interface VoicePeer {
  offer(): Promise<HarnessVoiceTransport>;
  accept(answer: HarnessVoiceTransport): Promise<void>;
  setMuted(muted: boolean): void;
  close(): void;
}

export type CreateVoicePeer = (onState: (state: string) => void) => VoicePeer;

export type HarnessVoiceClient = Pick<
  DaemonClient,
  "startHarnessVoice" | "stopHarnessVoice" | "on"
>;

interface HarnessCallOptions {
  client: HarnessVoiceClient;
  agentId: string;
  callId: string;
  createPeer: CreateVoicePeer;
  reserveMicrophone?(): () => void;
  onEvent(event: HarnessVoiceEvent): void;
}

export function createHarnessCall({
  client,
  agentId,
  callId,
  createPeer,
  reserveMicrophone,
  onEvent,
}: HarnessCallOptions) {
  const abort = new AbortController();
  let sent = false;
  let closed = false;
  let releaseMicrophone: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disconnected: ReturnType<typeof setTimeout> | undefined;
  let peer: VoicePeer | undefined;

  function onPeerState(state: string) {
    if (closed) return;
    if (state === "connected") {
      clearTimeout(timer);
      clearTimeout(disconnected);
      disconnected = undefined;
      onEvent({ type: "state", state: "listening" });
    } else if (state === "disconnected") {
      disconnected ??= setTimeout(failed, 8_000);
    } else if (state === "failed" || state === "closed") {
      failed();
    }
  }

  const unsubscribe = client.on("voice.harness.event", ({ payload }) => {
    if (closed || payload.agentId !== agentId || payload.callId !== callId) return;
    if (payload.event.type === "closed") sent = false;
    onEvent(payload.event);
  });

  function failed() {
    if (!closed) onEvent({ type: "closed", error: "Voice connection failed" });
  }

  async function connect() {
    if (closed) return;
    releaseMicrophone = reserveMicrophone?.();
    peer = createPeer(onPeerState);
    timer = setTimeout(failed, 60_000);
    const transport = await peer.offer();
    if (closed) return;
    sent = true;
    const answer = await client.startHarnessVoice({
      agentId,
      callId,
      transport,
      signal: abort.signal,
    });
    if (!closed) await peer.accept(answer);
  }

  function stop() {
    if (closed) return;
    closed = true;
    abort.abort();
    clearTimeout(timer);
    clearTimeout(disconnected);
    unsubscribe();
    try {
      peer?.close();
    } finally {
      releaseMicrophone?.();
    }
    // Never wait for an unreachable host before releasing the local microphone.
    if (sent) void client.stopHarnessVoice({ agentId, callId }).catch(() => undefined);
  }

  return { connect, stop, setMuted: (muted: boolean) => peer?.setMuted(muted) };
}
