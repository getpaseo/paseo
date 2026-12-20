import type { HarnessVoiceCall, HarnessVoiceInput } from "../../agent-sdk-types.js";
import { HarnessVoice } from "../harness-voice.js";
import type { CodexAppServerClient } from "./app-server-transport.js";

function isSdpAnswer(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 * 1024 && value.trim().length > 0;
}

interface VoiceThread {
  threadId: string;
  client: Pick<CodexAppServerClient, "request">;
}

export class CodexVoice {
  private readonly voice = new HarnessVoice();
  private thread?: { id: string; accept(sdp: string): void };
  private readonly partial = new Map<string, { messageId: string; text: string }>();
  private messageCounter = 0;

  get active() {
    return this.voice.active;
  }

  start(input: HarnessVoiceInput, prepare: () => Promise<VoiceThread>): HarnessVoiceCall {
    return this.voice.start(input, async (call) => {
      const { client, threadId } = await prepare();
      call.bind(async () => {
        this.thread = undefined;
        this.partial.clear();
        await client.request("thread/realtime/stop", { threadId }, 5_000);
      });
      this.partial.clear();
      this.thread = {
        id: threadId,
        accept: (sdp) => call.accept({ type: "webrtc", sdp }),
      };
      // Codex owns the sideband and delegates into this thread. The answer is a
      // notification and can arrive before or after the RPC acknowledgement.
      await client.request(
        "thread/realtime/start",
        {
          threadId,
          version: "v3",
          outputModality: "audio",
          clientManagedHandoffs: false,
          includeStartupContext: true,
          transport: input.transport,
        },
        30_000,
      );
    });
  }

  notification(method: string, params: Record<string, unknown> | undefined): void {
    if (!this.thread || !params || params.threadId !== this.thread.id) return;
    switch (method) {
      case "thread/realtime/sdp":
        if (isSdpAnswer(params.sdp)) {
          this.thread.accept(params.sdp);
        } else {
          this.voice.fail("Codex returned an invalid voice answer");
        }
        return;
      case "thread/realtime/error":
        this.voice.fail(typeof params.message === "string" ? params.message : "Codex voice failed");
        return;
      case "thread/realtime/closed":
        this.end();
        return;
      case "thread/realtime/transcript/delta":
      case "thread/realtime/transcript/done": {
        const role = params.role;
        if (role !== "user" && role !== "assistant") return;
        const final = method === "thread/realtime/transcript/done";
        const part = final ? params.text : params.delta;
        if (typeof part !== "string") return;
        const message = this.partial.get(role) ?? {
          messageId: String(++this.messageCounter),
          text: "",
        };
        message.text = final ? part : message.text + part;
        if (final) this.partial.delete(role);
        else this.partial.set(role, message);
        this.voice.emit({
          type: "transcript",
          role,
          ...message,
          status: final ? "final" : "interim",
        });
      }
    }
  }

  end(error?: string): void {
    this.thread = undefined;
    this.partial.clear();
    this.voice.end(error);
  }
}
