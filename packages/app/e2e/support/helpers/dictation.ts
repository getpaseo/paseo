import {
  DictationStreamStartMessageSchema,
  DictationStreamChunkMessageSchema,
  DictationStreamFinishMessageSchema,
  DictationStreamFinalMessageSchema,
} from "@getpaseo/protocol/messages";
import type { WebSocketRoute } from "@playwright/test";
import { expect, type Page } from "../fixtures";
import { daemonWsRoutePattern } from "./daemon-port";
import { parseWsJsonFrame } from "./ws-frames";

/**
 * Replaces the browser microphone with an oscillator. `silent` keeps the stream
 * running at zero gain, which is what a muted or wrongly routed input delivers.
 */
export async function installSyntheticMicrophone(
  page: Page,
  options: { silent?: boolean } = {},
): Promise<void> {
  await page.addInitScript((silent: boolean) => {
    const mediaDevices = navigator.mediaDevices;
    Object.defineProperty(mediaDevices, "getUserMedia", {
      configurable: true,
      value: async () => {
        const context = new AudioContext();
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        gain.gain.value = silent ? 0 : 1;
        const destination = context.createMediaStreamDestination();
        oscillator.connect(gain);
        gain.connect(destination);
        oscillator.start();
        return destination.stream;
      },
    });
  }, options.silent ?? false);
}

/** Observe real browser/daemon traffic without intercepting or answering it. */
export function observeDictation(page: Page) {
  const streams = new Map<string, { audio: Map<number, string>; finalSeq: number }>();
  const recordings: Array<{ audio: string[]; finalSeq: number; text: string }> = [];
  function requireStream(id: string) {
    const stream = streams.get(id);
    if (!stream) throw new Error("Missing dictation stream start for " + id);
    return stream;
  }
  let resolveAudio!: () => void;
  const firstChunk = new Promise<void>((resolve) => {
    resolveAudio = resolve;
  });

  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      const request = sessionMessage(payload);
      if (!request) return;
      if (request.type === "dictation_stream_start") {
        const { dictationId } = DictationStreamStartMessageSchema.parse(request);
        streams.set(dictationId, { audio: new Map(), finalSeq: -1 });
      }
      if (request.type === "dictation_stream_chunk") {
        const { dictationId, seq, audio } = DictationStreamChunkMessageSchema.parse(request);
        expect(audio.length).toBeGreaterThan(0);
        requireStream(dictationId).audio.set(seq, audio);
        resolveAudio();
      }
      if (request.type === "dictation_stream_finish") {
        const { dictationId, finalSeq } = DictationStreamFinishMessageSchema.parse(request);
        requireStream(dictationId).finalSeq = finalSeq;
      }
    });
    socket.on("framereceived", ({ payload }) => {
      const response = sessionMessage(payload);
      if (response?.type !== "dictation_stream_final") return;
      const final = DictationStreamFinalMessageSchema.parse(response).payload;
      const stream = requireStream(final.dictationId);
      recordings.push({
        audio: [...stream.audio.entries()].sort(([a], [b]) => a - b).map(([, chunk]) => chunk),
        finalSeq: stream.finalSeq,
        text: final.text,
      });
    });
  });
  return { waitForAudio: () => firstChunk, recordings };
}

export function sessionMessage(payload: string | Buffer): Record<string, unknown> | null {
  const envelope = parseWsJsonFrame<{ type?: string; message?: Record<string, unknown> }>(payload);
  return envelope?.type === "session" ? (envelope.message ?? null) : null;
}

export async function recordDictation(page: Page, observed: { waitForAudio(): Promise<void> }) {
  await page.getByRole("button", { name: "Start dictation", exact: true }).click();
  await observed.waitForAudio();
  await page.getByRole("button", { name: "Insert transcription", exact: true }).click();
}

export async function expectEmptyDictation(page: Page) {
  const message = page.getByText("No transcription was returned. Tap retry to try again.", {
    exact: true,
  });
  await expect(message).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel dictation" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry dictation" })).toBeVisible();
}

export async function retryDictation(page: Page) {
  await page.getByRole("button", { name: "Retry dictation", exact: true }).click();
}

export async function discardDictation(page: Page) {
  await page.getByRole("button", { name: "Cancel dictation", exact: true }).click();
}

export async function startDictation(page: Page) {
  await page.getByRole("button", { name: "Start dictation", exact: true }).click();
}

export async function insertDictation(page: Page) {
  await page.getByRole("button", { name: "Insert transcription", exact: true }).click();
}

export async function expectDictationRecording(page: Page) {
  await expect(page.getByRole("button", { name: "Cancel dictation", exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Insert transcription", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Insert transcription and send", exact: true }),
  ).toBeVisible();
}

export async function expectDictationProcessing(page: Page) {
  await expect(page.getByRole("button", { name: "Cancel dictation", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Insert transcription", exact: true })).toHaveCount(
    0,
  );
}

function sendSessionFrame(ws: WebSocketRoute, message: Record<string, unknown>): void {
  ws.send(JSON.stringify({ type: "session", message }));
}

function enableDictationServerInfo(message: string | Buffer): string | Buffer {
  const envelope = parseWsJsonFrame<{ type?: unknown; message?: Record<string, unknown> }>(message);
  const payload = envelope?.message?.payload;
  if (
    envelope?.message?.type !== "status" ||
    !payload ||
    typeof payload !== "object" ||
    (payload as { status?: unknown }).status !== "server_info"
  ) {
    return message;
  }
  (payload as Record<string, unknown>).capabilities = {
    voice: {
      dictation: { enabled: true, reason: "" },
      voice: { enabled: false, reason: "Realtime voice is disabled in this test." },
    },
  };
  return JSON.stringify(envelope);
}

export interface DictationFaultHarnessOptions {
  transcript: string;
  hangStartAttempts?: number;
  failChunkOnce?: {
    streamIndex: number;
    seq: number;
    error: string;
    retryable?: boolean;
  };
}

export async function installDictationFaultHarness(
  page: Page,
  options: DictationFaultHarnessOptions,
) {
  const startedStreamIds: string[] = [];
  const cancelledStreamIds: string[] = [];
  const chunksByStream = new Map<string, number[]>();
  const finishSeqByStream = new Map<string, number>();
  let chunkErrorInjected = false;
  let offline = false;
  let activeBrowserSocket: WebSocketRoute | null = null;
  let activeServerSocket: ReturnType<WebSocketRoute["connectToServer"]> | null = null;
  const blockedConnectionWaiters = new Set<() => void>();

  const handleStart = (ws: WebSocketRoute, dictationId: string) => {
    startedStreamIds.push(dictationId);
    chunksByStream.set(dictationId, []);
    if (options.hangStartAttempts && startedStreamIds.length <= options.hangStartAttempts) {
      return;
    }
    sendSessionFrame(ws, {
      type: "dictation_stream_ack",
      payload: { dictationId, ackSeq: -1 },
    });
  };

  const handleChunk = (
    ws: WebSocketRoute,
    dictationId: string,
    request: Record<string, unknown>,
  ) => {
    const seq = typeof request.seq === "number" ? request.seq : 0;
    const seqs = chunksByStream.get(dictationId) ?? [];
    seqs.push(seq);
    chunksByStream.set(dictationId, seqs);

    const failRule = options.failChunkOnce;
    const streamIndex = startedStreamIds.indexOf(dictationId);
    if (
      failRule &&
      !chunkErrorInjected &&
      streamIndex === failRule.streamIndex &&
      seq === failRule.seq
    ) {
      chunkErrorInjected = true;
      sendSessionFrame(ws, {
        type: "dictation_stream_error",
        payload: {
          dictationId,
          error: failRule.error,
          retryable: failRule.retryable ?? true,
        },
      });
      return;
    }

    sendSessionFrame(ws, {
      type: "dictation_stream_ack",
      payload: { dictationId, ackSeq: seq },
    });
  };

  const handleFinish = (
    ws: WebSocketRoute,
    dictationId: string,
    request: Record<string, unknown>,
  ) => {
    const finalSeq = typeof request.finalSeq === "number" ? request.finalSeq : -1;
    finishSeqByStream.set(dictationId, finalSeq);
    sendSessionFrame(ws, {
      type: "dictation_stream_finish_accepted",
      payload: { dictationId, timeoutMs: 5_000 },
    });
    sendSessionFrame(ws, {
      type: "dictation_stream_final",
      payload: { dictationId, text: options.transcript },
    });
  };

  const handleDictationRequest = (
    ws: WebSocketRoute,
    request: Record<string, unknown> | null,
  ): boolean => {
    const dictationId = typeof request?.dictationId === "string" ? request.dictationId : null;
    if (!request || !dictationId) {
      return false;
    }
    if (request.type === "dictation_stream_start") {
      handleStart(ws, dictationId);
      return true;
    }
    if (request.type === "dictation_stream_chunk") {
      handleChunk(ws, dictationId, request);
      return true;
    }
    if (request.type === "dictation_stream_cancel") {
      cancelledStreamIds.push(dictationId);
      return true;
    }
    if (request.type === "dictation_stream_finish") {
      handleFinish(ws, dictationId, request);
      return true;
    }
    return false;
  };

  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    if (offline) {
      for (const resolve of blockedConnectionWaiters) {
        resolve();
      }
      blockedConnectionWaiters.clear();
      void ws.close({ code: 1008, reason: "Simulated offline host" });
      return;
    }

    const server = ws.connectToServer();
    activeBrowserSocket = ws;
    activeServerSocket = server;

    ws.onClose(() => {
      if (activeBrowserSocket === ws) {
        activeBrowserSocket = null;
        activeServerSocket = null;
      }
    });

    ws.onMessage((message) => {
      if (offline) {
        return;
      }
      if (handleDictationRequest(ws, sessionMessage(message))) {
        return;
      }
      server.send(message);
    });

    server.onMessage((message) => {
      if (!offline) {
        ws.send(enableDictationServerInfo(message));
      }
    });
  });

  return {
    getStartedStreamIds: () => startedStreamIds.slice(),
    getCancelledStreamIds: () => cancelledStreamIds.slice(),
    getChunkSeqsForStream: (id: string) => (chunksByStream.get(id) ?? []).slice(),
    getFinishSeqForStream: (id: string) => finishSeqByStream.get(id),
    async waitForStartCount(count: number, timeout = 15_000) {
      await expect.poll(() => startedStreamIds.length, { timeout }).toBe(count);
    },
    async waitForStreamChunks(id: string, minCount: number, timeout = 10_000) {
      await expect
        .poll(() => (chunksByStream.get(id) ?? []).length, { timeout })
        .toBeGreaterThanOrEqual(minCount);
    },
    async goOffline() {
      offline = true;
      const blocked = new Promise<void>((resolve) => {
        blockedConnectionWaiters.add(resolve);
      });
      const browser = activeBrowserSocket;
      const server = activeServerSocket;
      activeBrowserSocket = null;
      activeServerSocket = null;
      await server?.close().catch(() => undefined);
      await browser?.close({ code: 1008, reason: "Simulated offline host" }).catch(() => undefined);
      await blocked;
    },
    comeOnline() {
      offline = false;
    },
  };
}
