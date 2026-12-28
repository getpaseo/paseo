import type { HarnessVoiceEvent, HarnessVoiceTransport } from "@getpaseo/protocol/messages";
import type { HarnessVoiceCall, HarnessVoiceInput } from "../agent-sdk-types.js";

interface Negotiation {
  /** Register teardown before submitting the offer. */
  bind(stop: () => Promise<void>): void;
  accept(answer: HarnessVoiceTransport): void;
}

/** Provider RPCs may acknowledge a start separately from delivering the media answer. */
export class HarnessVoice {
  private current?: {
    emit: HarnessVoiceInput["emit"];
    end(error: string | null, needsStop: boolean): void;
    stop(): Promise<void>;
  };

  get active(): boolean {
    return !!this.current;
  }

  start(input: HarnessVoiceInput, connect: (call: Negotiation) => Promise<void>): HarnessVoiceCall {
    if (this.current) throw new Error("A voice call is already active for this agent");
    let resolve!: (answer: HarnessVoiceTransport) => void;
    let reject!: (error: Error) => void;
    const negotiated = new Promise<HarnessVoiceTransport>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    let stopRemote: (() => Promise<void>) | undefined;
    let stopping: Promise<void> | undefined;
    let settled = false;
    let accepted: HarnessVoiceTransport | undefined;
    let acknowledged = false;
    const timer = setTimeout(() => reject(new Error("Voice negotiation timed out")), 30_000);
    const finish = () => {
      if (!accepted || !acknowledged || settled) return;
      clearTimeout(timer);
      settled = true;
      resolve(accepted);
    };
    const current = {
      emit: (event: HarnessVoiceEvent) => {
        if (!stopping) input.emit(event);
      },
      end: (reason: string | null, needsStop: boolean) => {
        if (stopping || this.current !== current) return;
        clearTimeout(timer);
        if (!settled) reject(new Error(reason ?? "Voice provider closed during setup"));
        if (needsStop) void current.stop().catch(() => undefined);
        else this.current = undefined;
        if (settled) input.emit({ type: "closed", error: reason });
      },
      stop: () => {
        if (this.current !== current) return Promise.resolve();
        if (stopping) return stopping;
        clearTimeout(timer);
        reject(new Error("Voice call stopped"));
        stopping = Promise.resolve()
          .then(() => stopRemote?.())
          .finally(() => {
            if (this.current === current) this.current = undefined;
          });
        return stopping;
      },
    };
    this.current = current;
    const answer = negotiated.catch(async (error: unknown) => {
      await current.stop().catch(() => undefined);
      throw error;
    });
    void connect({
      bind: (stop) => {
        if (stopping || this.current !== current) throw new Error("Voice call stopped");
        stopRemote = stop;
      },
      accept: (result) => {
        accepted = result;
        finish();
      },
    }).then(() => {
      acknowledged = true;
      return finish();
    }, reject);
    return { answer, stop: current.stop };
  }

  emit(event: Exclude<HarnessVoiceEvent, { type: "closed" }>): void {
    this.current?.emit(event);
  }

  /** A terminal notification or process exit has already ended the remote call. */
  end(error: string | null = null): void {
    this.current?.end(error, false);
  }

  /** A protocol error can leave the remote sideband open. */
  fail(error: string): void {
    this.current?.end(error, true);
  }
}
