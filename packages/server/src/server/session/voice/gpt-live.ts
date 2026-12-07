import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const callEndpoint =
  "https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas";
const model = "gpt-live-1.1-codex";
const credentialSchema = z.object({
  "openai-codex": z.object({
    type: z.literal("oauth"),
    access: z.string().min(1),
    accountId: z.string().min(1),
    expires: z.number(),
  }),
});
const delegation = z.object({
  type: z.literal("delegation.created"),
  item: z.object({
    type: z.literal("delegation"),
    target: z.literal("client"),
    id: z.string().min(1),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  }),
});

export interface GptLiveCallbacks {
  delegate: (prompt: string) => Promise<string>;
  play: (pcm: Buffer) => void;
  disconnected: () => void;
}

export async function openGptLive(callbacks: GptLiveCallbacks, signal: AbortSignal) {
  const configDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const credential = await readFile(join(configDir, "auth.json"), "utf8")
    .then((content) => credentialSchema.parse(JSON.parse(content))["openai-codex"])
    .catch(() => {
      throw new Error("Sign in to OpenAI Codex in Pi on this host to use GPT voice.");
    });
  if (credential.expires <= Date.now())
    throw new Error("Open Pi on this host to renew your ChatGPT sign-in.");
  const { default: rtc } = await import("@roamhq/wrtc").catch(() => {
    throw new Error("GPT voice requires the WebRTC runtime on this host.");
  });
  signal.throwIfAborted();
  const peer = new rtc.RTCPeerConnection();
  const source = new rtc.nonstandard.RTCAudioSource();
  const track = source.createTrack();
  const channel = peer.createDataChannel("oai-events");
  let sink: InstanceType<typeof rtc.nonstandard.RTCAudioSink> | undefined;
  let closed = false;
  const seen = new Set<string>();
  // The app sends 16 kHz mono PCM in bursts. libwebrtc consumes a frame every 10 ms.
  let input = Buffer.alloc(0);
  const silence = new Int16Array(160);
  const clock = setInterval(() => {
    const samples =
      input.length >= 320 ? new Int16Array(input.buffer, input.byteOffset, 160).slice() : silence;
    source.onData({ samples, sampleRate: 16000 });
    if (input.length >= 320) input = input.subarray(320);
  }, 10);
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(clock);
    signal.removeEventListener("abort", close);
    sink?.stop();
    if (channel.readyState === "open") channel.send(JSON.stringify({ type: "session.close" }));
    channel.close();
    track.stop();
    peer.close();
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    peer.addTrack(track);
    let output: number[] = [];
    peer.ontrack = (event) => {
      sink = new rtc.nonstandard.RTCAudioSink(event.track);
      sink.ondata = ({
        samples,
        sampleRate,
        channelCount,
      }: {
        samples: Int16Array;
        sampleRate: number;
        channelCount: number;
      }) => {
        // Opus is decoded at 48 kHz; the Paseo player accepts 24 kHz mono.
        for (let i = 0; i < samples.length; i += channelCount * (sampleRate / 24000)) {
          output.push(samples[Math.floor(i)]);
        }
        if (output.length >= 2400) {
          if (output.some((s) => Math.abs(s) > 4))
            callbacks.play(Buffer.from(Int16Array.from(output).buffer));
          output = [];
        }
      };
    };
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const ready = { promise, resolve: resolveReady, reject: rejectReady };
    void ready.promise.catch(() => undefined);
    channel.addEventListener("close", () => {
      ready.reject(new Error("GPT voice disconnected."));
      if (!closed) callbacks.disconnected();
    });
    channel.addEventListener("message", ({ data }) => {
      if (closed || typeof data !== "string") return;
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        return;
      }
      if (event.type === "session.started") ready.resolve();
      if (event.type === "error") {
        ready.reject(new Error("OpenAI rejected the voice session."));
        callbacks.disconnected();
        return;
      }
      const request = delegation.safeParse(event);
      if (!request.success) return;
      const { id, content } = request.data.item;
      const prompt = content
        .filter((x) => x.type === "input_text")
        .map((x) => x.text ?? "")
        .join("")
        .trim();
      if (!prompt || seen.has(id)) return;
      seen.add(id);
      void callbacks
        .delegate(prompt)
        .catch(() => "The agent could not complete that request. Check the conversation in Paseo.")
        .then((text) => {
          if (!closed && channel.readyState === "open")
            channel.send(
              JSON.stringify({
                type: "delegation.context.append",
                delegation_item_id: id,
                channel: "speakable",
                content: [{ type: "input_text", text }],
              }),
            );
          return undefined;
        });
    });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    const response = await fetch(callEndpoint, {
      method: "POST",
      redirect: "error",
      signal: deadline,
      headers: {
        Authorization: "Bearer " + credential.access,
        "ChatGPT-Account-Id": credential.accountId,
        "Content-Type": "application/json",
        "OpenAI-Alpha": "quicksilver=v2",
      },
      body: JSON.stringify({
        sdp: offer.sdp,
        session: {
          model,
          delegation: { type: "client" },
          instructions:
            "You are the voice interface for the selected Paseo conversation. Delegate every request for workspace information or action to the client. Speak the agent's result concisely.",
        },
      }),
    });
    if (!response.ok)
      throw new Error("OpenAI could not start GPT voice (HTTP " + response.status + ").");
    await peer.setRemoteDescription({ type: "answer", sdp: await response.text() });
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(new Error("GPT voice connection timed out or was canceled."));
      if (deadline.aborted) return abort();
      deadline.addEventListener("abort", abort, { once: true });
      void ready.promise
        .then(resolve, reject)
        .finally(() => deadline.removeEventListener("abort", abort));
    });
    return {
      close,
      append(audio: string, format = "audio/pcm;rate=16000;bits=16") {
        if (!format.includes("pcm") || !format.includes("16000")) return;
        if (closed) return;
        const bytes = Buffer.from(audio, "base64");
        if (bytes.length % 2) return;
        input = Buffer.concat([input, bytes]);
        if (input.length > 32000) input = input.subarray(input.length - 32000);
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
