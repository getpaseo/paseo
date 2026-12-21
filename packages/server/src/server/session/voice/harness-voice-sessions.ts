import type { HarnessVoiceInput, HarnessVoiceCall } from "../../agent/agent-sdk-types.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import type { OwnedOperation, SessionDelivery } from "../owned-subscriptions/index.js";

type Request = Extract<
  SessionInboundMessage,
  {
    type: "voice.harness.start.request" | "voice.harness.stop.request";
  }
>;

interface CallOwner {
  agentId: string;
  callId: string;
  owner: OwnedOperation;
}

interface VoiceHost {
  start(agentId: string, input: HarnessVoiceInput, signal: AbortSignal): Promise<HarnessVoiceCall>;
  reserve(agentId: string): (() => void) | undefined;
  reportStopError?(error: unknown): void;
  reply(message: SessionOutboundMessage): void;
}

/** Keep SDP and transcripts on the physical socket that negotiated this call, even over a relay. */
export class HarnessVoiceSessions {
  private readonly calls = new Map<object, CallOwner>();

  constructor(
    private readonly delivery: SessionDelivery,
    private readonly host: VoiceHost,
  ) {}

  async handleMessage(message: Request): Promise<void> {
    const { agentId, callId, requestId } = message;
    const source = this.delivery.currentSource;
    if (!source) throw new Error("Voice request has no source");
    const existing = this.calls.get(source);
    if (message.type === "voice.harness.stop.request") {
      // Retrying an old hang-up must never close a newer call.
      if (existing?.callId === callId && existing.agentId === agentId)
        await existing.owner.release();
      this.host.reply({ type: "voice.harness.stop.response", payload: { requestId } });
      return;
    }
    if (existing) throw new Error("End the current voice call first");

    let releaseAgent: (() => void) | undefined;
    let pending: Promise<HarnessVoiceCall> | undefined;
    const owner = this.delivery.operation(
      (frame) => frame.type === "voice.harness.event",
      async () => {
        try {
          const call = await pending?.catch(() => undefined);
          await call?.stop();
        } catch (error) {
          // A failed remote stop must not prevent detaching this socket.
          this.host.reportStopError?.(error);
        } finally {
          this.calls.delete(source);
          releaseAgent?.();
        }
      },
    );
    this.calls.set(source, { owner, agentId, callId });
    try {
      releaseAgent = this.host.reserve(agentId);
      pending = this.host.start(
        agentId,
        {
          transport: message.transport,
          emit: (event) => {
            owner.emit({ type: "voice.harness.event", payload: { agentId, callId, event } });
            if (event.type === "closed") void owner.release();
          },
        },
        owner.signal,
      );
      const call = await pending;
      const transport = await call.answer;
      owner.signal.throwIfAborted();
      this.host.reply({ type: "voice.harness.start.response", payload: { requestId, transport } });
    } catch (error) {
      await owner.release();
      throw error;
    }
  }
}
