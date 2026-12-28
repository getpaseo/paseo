import {
  DictationStreamStartMessageSchema,
  DictationStreamChunkMessageSchema,
  DictationStreamFinishMessageSchema,
  DictationStreamFinalMessageSchema,
} from "@getpaseo/protocol/messages";
import { expect, type Page } from "../fixtures";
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
        window.addEventListener("synthetic-microphone-lost", () => {
          for (const track of destination.stream.getTracks())
            track.dispatchEvent(new Event("ended"));
        });
        return destination.stream;
      },
    });
  }, options.silent ?? false);
}

/** Ends the live microphone track, as unplugging the device does. */
export async function loseMicrophone(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event("synthetic-microphone-lost")));
}

/** The next recording opens the microphone but never receives a frame from it. */
export async function withholdMicrophoneAudio(page: Page) {
  await page.evaluate(() => {
    const createScriptProcessor = AudioContext.prototype.createScriptProcessor;
    AudioContext.prototype.createScriptProcessor = function () {
      AudioContext.prototype.createScriptProcessor = createScriptProcessor;
      return this.createGain() as unknown as ScriptProcessorNode;
    };
  });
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

function dictationToast(page: Page) {
  return page.getByTestId("dictation-toast");
}

export async function expectDictationToast(
  page: Page,
  message: string | RegExp,
  options?: { timeout?: number },
) {
  await expect(dictationToast(page)).toHaveText(message, options);
}

export async function expectNoDictationToast(page: Page) {
  await expect(dictationToast(page)).toHaveCount(0);
}

/**
 * Records every dictation toast from now on, so one that comes and goes between two checks still
 * counts.
 */
export async function recordDictationToasts(page: Page) {
  const recorded = await page.evaluateHandle(() => {
    const messages: string[] = [];
    let shown: Element | null = null;
    const record = () => {
      const toast = document.querySelector('[data-testid="dictation-toast"]');
      const message = toast?.textContent;
      if (message && (toast !== shown || message !== messages.at(-1))) messages.push(message);
      shown = toast;
    };
    record();
    new MutationObserver(record).observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return messages;
  });
  return { messages: () => recorded.jsonValue() };
}

/** The bar waits for Retry or Discard and keeps the recording's length on screen. */
export async function expectDictationDecision(page: Page) {
  await expect(page.getByRole("button", { name: "Discard recording", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry dictation", exact: true })).toBeVisible();
  await expect(page.getByText(/^\d{2}:\d{2}$/)).toBeVisible();
}

export async function expectEmptyDictation(page: Page) {
  await expectDictationToast(page, "No speech detected");
  await expectDictationDecision(page);
}

export async function retryDictation(page: Page) {
  await page.getByRole("button", { name: "Retry dictation", exact: true }).click();
}

export async function discardDictation(page: Page) {
  await page.getByRole("button", { name: "Discard recording", exact: true }).click();
}
