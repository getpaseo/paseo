/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { takePendingDictationTranscript } from "@/dictation/pending-dictation";
import type { UseDictationOptions } from "./use-dictation.shared";
import { useDictation } from "./use-dictation";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => undefined },
}));

vi.mock("@/audio", () => ({
  AudioCaptureStartError: class AudioCaptureStartError extends Error {
    reason = "startFailed" as const;
  },
}));

vi.mock("@/hooks/use-dictation-audio-source", () => ({
  useDictationAudioSource: (options: { onPcmSegment: (audioData: string) => void }) => ({
    start: async () => {
      options.onPcmSegment("seg0");
    },
    stop: async () => undefined,
    volume: 0,
    isPaused: false,
  }),
}));

type RawListener = (message: {
  type: string;
  payload: { dictationId: string; ackSeq: number };
}) => void;

class FakeClient {
  isConnected = true;
  finishes: Array<{ dictationId: string; finalSeq: number }> = [];
  private finishResolvers: Array<(value: { dictationId: string; text: string }) => void> = [];
  private rawListeners = new Set<RawListener>();

  subscribeConnectionStatus(): () => void {
    return () => undefined;
  }

  on(): () => void {
    return () => undefined;
  }

  subscribeRawMessages(handler: RawListener): () => void {
    this.rawListeners.add(handler);
    return () => {
      this.rawListeners.delete(handler);
    };
  }

  async startDictationStream(): Promise<void> {}

  sendDictationStreamChunk(dictationId: string, seq: number): void {
    const message = {
      type: "dictation_stream_ack",
      payload: { dictationId, ackSeq: seq },
    };
    for (const listener of this.rawListeners) {
      listener(message);
    }
  }

  finishDictationStream(
    dictationId: string,
    finalSeq: number,
  ): Promise<{ dictationId: string; text: string }> {
    this.finishes.push({ dictationId, finalSeq });
    return new Promise((resolve) => {
      this.finishResolvers.push(resolve);
    });
  }

  cancelDictationStream(): void {}

  resolveFinish(text: string): void {
    const resolve = this.finishResolvers.shift();
    if (!resolve) {
      throw new Error("no pending finish to resolve");
    }
    resolve({ dictationId: this.finishes[0]?.dictationId ?? "dictation", text });
  }
}

const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  await Promise.resolve();
};

function makeOptions(
  client: FakeClient,
  overrides: Partial<UseDictationOptions> = {},
): UseDictationOptions {
  return {
    client: client as unknown as UseDictationOptions["client"],
    onTranscript: vi.fn(),
    ...overrides,
  };
}

describe("useDictation pending transcripts", () => {
  it("delivers a transcript that resolves after unmount when the same conversation remounts", async () => {
    const client = new FakeClient();
    const onTranscript = vi.fn();
    const first = renderHook(() =>
      useDictation(
        makeOptions(client, {
          onTranscript,
          pendingKey: "server-1:agent-1",
          isAutoSendArmed: () => true,
          onPendingTranscript: vi.fn(),
        }),
      ),
    );

    await act(async () => {
      await first.result.current.startDictation();
      await settle();
    });
    expect(first.result.current.isRecording).toBe(true);

    let confirmPromise: Promise<void> | undefined;
    await act(async () => {
      confirmPromise = first.result.current.confirmDictation();
      await settle();
    });
    expect(client.finishes).toHaveLength(1);

    first.unmount();

    await act(async () => {
      client.resolveFinish("hello world");
      await confirmPromise;
      await settle();
    });

    // The unmounted composer must not receive the transcript directly, and
    // the text must not be lost either: it is held for the conversation.
    expect(onTranscript).not.toHaveBeenCalled();

    const onPendingTranscript = vi.fn();
    const second = renderHook(() =>
      useDictation(
        makeOptions(client, {
          pendingKey: "server-1:agent-1",
          onPendingTranscript,
        }),
      ),
    );

    expect(onPendingTranscript).toHaveBeenCalledTimes(1);
    expect(onPendingTranscript).toHaveBeenCalledWith({
      text: "hello world",
      requestId: expect.any(String),
      autoSend: true,
    });
    expect(takePendingDictationTranscript("server-1:agent-1")).toBeNull();
    second.unmount();
  });

  it("delivers a transcript that resolves while mounted directly and stashes nothing", async () => {
    const client = new FakeClient();
    const onTranscript = vi.fn();
    const view = renderHook(() =>
      useDictation(makeOptions(client, { onTranscript, pendingKey: "server-1:agent-2" })),
    );

    await act(async () => {
      await view.result.current.startDictation();
      await settle();
    });

    await act(async () => {
      const confirmPromise = view.result.current.confirmDictation();
      await settle();
      client.resolveFinish("direct text");
      await confirmPromise;
      await settle();
    });

    expect(onTranscript).toHaveBeenCalledTimes(1);
    expect(onTranscript).toHaveBeenCalledWith("direct text", {
      requestId: expect.any(String),
    });
    expect(takePendingDictationTranscript("server-1:agent-2")).toBeNull();
    view.unmount();
  });

  it("stashes nothing when unmounted while still recording", async () => {
    const client = new FakeClient();
    const view = renderHook(() =>
      useDictation(makeOptions(client, { pendingKey: "server-1:agent-3" })),
    );

    await act(async () => {
      await view.result.current.startDictation();
      await settle();
    });
    expect(view.result.current.isRecording).toBe(true);

    view.unmount();
    expect(takePendingDictationTranscript("server-1:agent-3")).toBeNull();
  });
});
