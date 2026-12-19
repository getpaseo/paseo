import { readFile } from "node:fs/promises";

import { expect, test, type Page } from "../support/fixtures";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { parseWsJsonFrame } from "../support/helpers/ws-frames";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { composerLocator, expectComposerVisible } from "../support/helpers/composer";

test.use({ channel: "chromium", launchOptions: { args: ["--use-fake-device-for-media-stream"] } });

const FAILURE = "Timed out waiting for final transcription";

type WebSocketMessage = string | Buffer;

function sessionMessage(message: WebSocketMessage): Record<string, unknown> | null {
  const envelope = parseWsJsonFrame<{ type?: unknown; message?: Record<string, unknown> }>(message);
  return envelope?.type === "session" && envelope.message ? envelope.message : null;
}

function enableDictationCapability(message: WebSocketMessage): WebSocketMessage {
  const envelope = parseWsJsonFrame<{ message?: { type?: unknown; payload?: unknown } }>(message);
  const payload = envelope?.message?.payload as Record<string, unknown> | undefined;
  if (envelope?.message?.type !== "status" || payload?.status !== "server_info") {
    return message;
  }
  payload.capabilities = {
    voice: {
      dictation: { enabled: true, reason: "" },
      voice: { enabled: false, reason: "Realtime voice is disabled in this test." },
    },
  };
  return JSON.stringify(envelope);
}

async function installSyntheticMicrophone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: async () => {
        const context = new AudioContext();
        const oscillator = context.createOscillator();
        const destination = context.createMediaStreamDestination();
        oscillator.connect(destination);
        oscillator.start();
        return destination.stream;
      },
    });
  });
}

// The daemon accepts the audio, then fails the transcription, as a stalled speech worker does.
async function failEveryTranscription(page: Page): Promise<{ audioReceived: Promise<void> }> {
  let resolveAudio!: () => void;
  const audioReceived = new Promise<void>((resolve) => {
    resolveAudio = resolve;
  });
  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = ws.connectToServer();
    const send = (message: Record<string, unknown>) =>
      ws.send(JSON.stringify({ type: "session", message }));
    ws.onMessage((message) => {
      const request = sessionMessage(message);
      const dictationId = typeof request?.dictationId === "string" ? request.dictationId : null;
      if (request?.type === "dictation_stream_start" && dictationId) {
        send({ type: "dictation_stream_ack", payload: { dictationId, ackSeq: -1 } });
        return;
      }
      if (request?.type === "dictation_stream_chunk" && dictationId) {
        const seq = typeof request.seq === "number" ? request.seq : 0;
        send({ type: "dictation_stream_ack", payload: { dictationId, ackSeq: seq } });
        if (seq >= 2) {
          resolveAudio();
        }
        return;
      }
      if (request?.type === "dictation_stream_finish" && dictationId) {
        send({
          type: "dictation_stream_error",
          payload: { dictationId, error: FAILURE, retryable: true },
        });
        return;
      }
      server.send(message);
    });
    server.onMessage((message) => ws.send(enableDictationCapability(message)));
  });
  return { audioReceived };
}

test("saves a failed dictation's recording as a WAV file and keeps it for Retry", async ({
  page,
}) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "dictation-save-",
    title: "Save failed dictation",
  });
  await installSyntheticMicrophone(page);
  const harness = await failEveryTranscription(page);
  try {
    await openAgentRoute(page, agent);
    await expectComposerVisible(page);

    await page.getByRole("button", { name: "Start dictation", exact: true }).click();
    await harness.audioReceived;
    await page.getByRole("button", { name: "Insert transcription", exact: true }).click();

    const save = page.getByRole("button", { name: "Save recording", exact: true });
    await expect(page.getByText(`Dictation failed: ${FAILURE}`)).toBeVisible();
    await expect(save).toBeVisible();
    if (process.env.DICTATION_SAVE_SCREENSHOT) {
      await page.screenshot({ path: process.env.DICTATION_SAVE_SCREENSHOT });
    }

    const [download] = await Promise.all([page.waitForEvent("download"), save.click()]);
    expect(download.suggestedFilename()).toMatch(/^dictation-\d{4}-\d{2}-\d{2}-\d{6}\.wav$/);
    const wav = await readFile(await download.path());
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(34)).toBe(16);
    const dataBytes = wav.readUInt32LE(40);
    expect(dataBytes).toBeGreaterThan(0);
    expect(wav.length).toBe(44 + dataBytes);

    // Saving keeps the recording: Retry still replays it, and Cancel still discards it.
    await expect(page.getByRole("button", { name: "Retry dictation", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Cancel dictation", exact: true }).click();
    await expect(composerLocator(page)).toBeEditable();
  } finally {
    await agent.cleanup();
  }
});
