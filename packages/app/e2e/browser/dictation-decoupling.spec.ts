import {
  DictationStreamCancelMessageSchema,
  DictationStreamChunkMessageSchema,
  DictationStreamFinishMessageSchema,
  DictationStreamStartMessageSchema,
} from "@getpaseo/protocol/messages";
import { expect, test, type Page } from "../support/fixtures";
import {
  composerLocator,
  expectComposerText,
  expectComposerVisible,
  fillComposerDraft,
} from "../support/helpers/composer";
import {
  installDaemonWebSocketGate,
  type DaemonWebSocketGate,
} from "../support/helpers/daemon-websocket-gate";
import { installSyntheticMicrophone } from "../support/helpers/dictation";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

test.use({ channel: "chromium", launchOptions: { args: ["--use-fake-device-for-media-stream"] } });

interface RecordedStream {
  dictationId: string;
  chunks: Map<number, Buffer>;
  finalSeq: number | null;
  cancelled: boolean;
}

interface DictationGateBehavior {
  holdStart?: (attemptIndex: number) => boolean;
  failChunk?: (attemptIndex: number, seq: number) => string | null;
  transcriptText: string;
}

function createDictationStreamController(gate: DaemonWebSocketGate) {
  const streams = new Map<string, RecordedStream>();
  const streamOrder: string[] = [];
  let behavior: DictationGateBehavior = { transcriptText: "Transcribed dictation" };

  gate.setServerMessageTransformer((message) => {
    const payload = message.payload;
    if (
      message.type !== "status" ||
      !payload ||
      typeof payload !== "object" ||
      (payload as { status?: unknown }).status !== "server_info"
    ) {
      return false;
    }
    (payload as Record<string, unknown>).capabilities = {
      voice: {
        dictation: { enabled: true, reason: "" },
        voice: { enabled: false, reason: "Realtime voice disabled in dictation decoupling spec." },
      },
    };
    return true;
  });

  gate.routeClientRequests((request) => {
    if (request.type === "dictation_stream_start") {
      const parsed = DictationStreamStartMessageSchema.parse(request);
      const attemptIndex = streamOrder.length;
      streamOrder.push(parsed.dictationId);
      streams.set(parsed.dictationId, {
        dictationId: parsed.dictationId,
        chunks: new Map(),
        finalSeq: null,
        cancelled: false,
      });
      if (behavior.holdStart?.(attemptIndex)) {
        return "hold";
      }
      return {
        reply: {
          type: "dictation_stream_ack",
          payload: { dictationId: parsed.dictationId, ackSeq: -1 },
        },
      };
    }

    if (request.type === "dictation_stream_chunk") {
      const parsed = DictationStreamChunkMessageSchema.parse(request);
      const stream = streams.get(parsed.dictationId);
      if (!stream) {
        throw new Error(`Received chunk for unknown dictation stream ${parsed.dictationId}`);
      }
      const bytes = Buffer.from(parsed.audio, "base64");
      expect(bytes.byteLength).toBeGreaterThan(0);
      stream.chunks.set(parsed.seq, bytes);

      const attemptIndex = streamOrder.indexOf(parsed.dictationId);
      const failureReason = behavior.failChunk?.(attemptIndex, parsed.seq) ?? null;
      if (failureReason) {
        return {
          reply: {
            type: "dictation_stream_error",
            payload: {
              dictationId: parsed.dictationId,
              error: failureReason,
              retryable: true,
            },
          },
        };
      }
      return {
        reply: {
          type: "dictation_stream_ack",
          payload: { dictationId: parsed.dictationId, ackSeq: parsed.seq },
        },
      };
    }

    if (request.type === "dictation_stream_finish") {
      const parsed = DictationStreamFinishMessageSchema.parse(request);
      const stream = streams.get(parsed.dictationId);
      if (!stream) {
        throw new Error(`Received finish for unknown dictation stream ${parsed.dictationId}`);
      }
      stream.finalSeq = parsed.finalSeq;
      return {
        reply: {
          type: "dictation_stream_final",
          payload: { dictationId: parsed.dictationId, text: behavior.transcriptText },
        },
      };
    }

    if (request.type === "dictation_stream_cancel") {
      const parsed = DictationStreamCancelMessageSchema.parse(request);
      const stream = streams.get(parsed.dictationId);
      if (stream) {
        stream.cancelled = true;
      }
      return "hold";
    }

    return null;
  }, "Unhandled dictation route error");

  return {
    configure(next: DictationGateBehavior) {
      behavior = next;
    },
    resetStreams() {
      streams.clear();
      streamOrder.length = 0;
    },
    getStreamCount: () => streamOrder.length,
    getStreamAt: (index: number): RecordedStream | undefined => {
      const id = streamOrder[index];
      return id ? streams.get(id) : undefined;
    },
  };
}

async function startRecording(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Start dictation", exact: true }).click();
  await expect(page.getByRole("button", { name: "Cancel dictation", exact: true })).toBeVisible();
}

async function waitForCapturedSecond(page: Page): Promise<void> {
  await expect(page.getByText(/^00:0[2-9]$/)).toBeVisible();
}

async function confirmDictationInsert(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Insert transcription", exact: true }).click();
}

async function expectOfflineProcessingWithAudio(page: Page): Promise<void> {
  // Confirming an empty recording transitions to empty(no-audio) with Retry/message;
  // confirming with buffered PCM keeps the overlay in processing with Cancel enabled.
  await expect(page.getByRole("button", { name: "Insert transcription", exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByRole("button", { name: "Retry dictation", exact: true })).toHaveCount(0);
  await expect(page.getByText(/No audio|No transcription/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cancel dictation", exact: true })).toBeEnabled();
}

async function cancelDictation(page: Page): Promise<void> {
  const cancelButton = page.getByRole("button", { name: "Cancel dictation", exact: true });
  await expect(cancelButton).toBeVisible();
  await expect(cancelButton).toBeEnabled();
  await cancelButton.click();
}

async function goOffline(gate: DaemonWebSocketGate): Promise<void> {
  await gate.drop();
  await gate.waitForBlockedConnection();
}

async function waitForAdmittedReconnect(
  gate: DaemonWebSocketGate,
  fetchAgentsBefore: number,
): Promise<void> {
  gate.restore();
  // The client only issues fetch_agents_request after server_info admission sets status="connected"
  // and notifies connection listeners (including DictationTranscriptionTransport).
  await expect
    .poll(() => gate.getClientRequestCount("fetch_agents_request"))
    .toBeGreaterThan(fetchAgentsBefore);
  await gate.waitForServerMessage("fetch_agents_response", fetchAgentsBefore + 1);
}

async function waitForStreamCount(
  dictation: ReturnType<typeof createDictationStreamController>,
  expected: number,
): Promise<void> {
  await expect.poll(() => dictation.getStreamCount()).toBe(expected);
}

async function waitForStreamChunk(
  dictation: ReturnType<typeof createDictationStreamController>,
  streamIndex: number,
  seq: number,
  timeout?: number,
): Promise<Buffer> {
  await expect
    .poll(() => dictation.getStreamAt(streamIndex)?.chunks.has(seq) ?? false, { timeout })
    .toBe(true);
  return dictation.getStreamAt(streamIndex)!.chunks.get(seq)!;
}

test.describe("Decoupled dictation capture and transport resilience", () => {
  test("preserves audio across start hang, mid-stream failure replay, offline confirm, and offline cancel", async ({
    page,
  }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "dictation-decoupling-",
      title: "Dictation decoupling",
    });
    await installSyntheticMicrophone(page);
    const gate = await installDaemonWebSocketGate(page);
    const dictation = createDictationStreamController(gate);

    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      await test.step("start hang keeps microphone live and transcribes buffered audio on confirm", async () => {
        dictation.resetStreams();
        dictation.configure({
          holdStart: (attempt) => attempt === 0,
          transcriptText: "Audio survived hung start",
        });

        await startRecording(page);
        await waitForStreamCount(dictation, 1);
        await waitForCapturedSecond(page);

        await confirmDictationInsert(page);
        await expectComposerText(page, "Audio survived hung start");

        const hungStream = dictation.getStreamAt(0);
        const recoveredStream = dictation.getStreamAt(1);
        expect(hungStream?.cancelled).toBe(true);
        expect(recoveredStream?.chunks.size).toBeGreaterThan(0);
        expect(recoveredStream?.finalSeq).toBe((recoveredStream?.chunks.size ?? 0) - 1);
        await fillComposerDraft(page, "");
      });

      await test.step("mid-stream segment failure replays identical pre-failure PCM bytes and transcribes", async () => {
        dictation.resetStreams();
        dictation.configure({
          failChunk: (attempt, seq) =>
            attempt === 0 && seq === 0 ? "Transient STT disconnect" : null,
          transcriptText: "Identical PCM replayed",
        });

        await startRecording(page);
        const firstAttemptBytes = await waitForStreamChunk(dictation, 0, 0);
        // Transport retries automatically without stopping capture and replays exact chunk 0 bytes.
        const replayedBytes = await waitForStreamChunk(dictation, 1, 0, 10_000);
        expect(Buffer.compare(replayedBytes, firstAttemptBytes)).toBe(0);

        await confirmDictationInsert(page);
        await expectComposerText(page, "Identical PCM replayed");
        await fillComposerDraft(page, "");
      });

      await test.step("offline Start and offline Confirm auto-transcribe on reconnect", async () => {
        dictation.resetStreams();
        dictation.configure({ transcriptText: "Offline recording transcribed on reconnect" });

        await goOffline(gate);
        await startRecording(page);
        await waitForCapturedSecond(page);
        expect(dictation.getStreamCount()).toBe(0);

        await confirmDictationInsert(page);
        await expectOfflineProcessingWithAudio(page);
        expect(dictation.getStreamCount()).toBe(0);

        gate.restore();
        await expectComposerText(page, "Offline recording transcribed on reconnect");
        const stream = dictation.getStreamAt(0);
        expect(stream?.chunks.size).toBeGreaterThan(0);
        expect(stream?.finalSeq).toBe((stream?.chunks.size ?? 0) - 1);
      });

      await test.step("clicking Cancel while processing offline discards cleanly without transmitting on reconnect", async () => {
        await fillComposerDraft(page, "Keep draft after offline cancel");
        dictation.resetStreams();
        dictation.configure({ transcriptText: "Must never be transcribed" });

        await goOffline(gate);
        await startRecording(page);
        await waitForCapturedSecond(page);
        await confirmDictationInsert(page);
        await expectOfflineProcessingWithAudio(page);

        await cancelDictation(page);
        await expect(composerLocator(page)).toBeEditable();
        await expectComposerText(page, "Keep draft after offline cancel");

        const fetchAgentsBefore = gate.getClientRequestCount("fetch_agents_request");
        await waitForAdmittedReconnect(gate, fetchAgentsBefore);
        expect(dictation.getStreamCount()).toBe(0);
        await expectComposerText(page, "Keep draft after offline cancel");
      });
    } finally {
      await agent.cleanup();
    }
  });
});
