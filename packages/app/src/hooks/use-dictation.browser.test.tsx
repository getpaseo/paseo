import { act, cleanup, render } from "@testing-library/react";
import { Profiler } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OutputMute } from "@/audio/output-mute";
import { useDictation, type UseDictationResult } from "@/hooks/use-dictation";
import { i18n } from "@/i18n/i18next";

const latestHandle: { current: UseDictationResult | null } = { current: null };

afterEach(() => {
  latestHandle.current = null;
  cleanup();
  vi.unstubAllGlobals();
});

const NOOP = () => {};

function recordCommitPhases(phases: string[]): React.ProfilerOnRenderCallback {
  return (_, phase) => {
    phases.push(phase);
  };
}

function createFakeOutputMute(): OutputMute & { calls: Array<"mute" | "restore"> } {
  const calls: Array<"mute" | "restore"> = [];
  return {
    isSupported: true,
    calls,
    async mute() {
      calls.push("mute");
    },
    async restore() {
      calls.push("restore");
    },
  };
}

function installFakeBrowserMicrophone() {
  const trackTarget = new EventTarget();
  const track = Object.assign(trackTarget, {
    kind: "audio",
    stop: vi.fn(),
  }) as unknown as MediaStreamTrack;
  const stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;

  class FakeAudioContext {
    sampleRate = 48_000;
    destination = {};
    createMediaStreamSource() {
      return { connect: vi.fn(), disconnect: vi.fn() };
    }
    createScriptProcessor() {
      return { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null };
    }
    createGain() {
      return { gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
    }
    async close() {}
  }

  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(navigator, "mediaDevices", {
    value: {
      getUserMedia: vi.fn(async () => stream),
    },
    configurable: true,
  });
  vi.stubGlobal("AudioContext", FakeAudioContext);

  return {
    track,
    endTrack() {
      trackTarget.dispatchEvent(new Event("ended"));
    },
  };
}

function DictationProbe({
  targetKey,
  muteAudioWhileDictating = true,
  outputMute,
}: {
  targetKey: string;
  muteAudioWhileDictating?: boolean;
  outputMute?: OutputMute;
}) {
  const handle = useDictation({
    targetKey,
    client: null,
    onTranscript: NOOP,
    muteAudioWhileDictating,
    outputMute,
  });
  latestHandle.current = handle;
  return <span data-testid="dictation-status">{handle.status.kind}</span>;
}

describe("useDictation", () => {
  it("switches the target in one commit when already idle", () => {
    const phases: string[] = [];
    const onRender = recordCommitPhases(phases);
    const view = render(
      <I18nextProvider i18n={i18n}>
        <Profiler id="dictation" onRender={onRender}>
          <DictationProbe targetKey="first" muteAudioWhileDictating={false} />
        </Profiler>
      </I18nextProvider>,
    );

    expect(view.getByTestId("dictation-status").textContent).toBe("idle");
    phases.length = 0;

    view.rerender(
      <I18nextProvider i18n={i18n}>
        <Profiler id="dictation" onRender={onRender}>
          <DictationProbe targetKey="second" muteAudioWhileDictating={false} />
        </Profiler>
      </I18nextProvider>,
    );

    expect(view.getByTestId("dictation-status").textContent).toBe("idle");
    expect(phases).toEqual(["update"]);
  });

  it("mutes on start and restores on cancel, unexpected track end, and target change", async () => {
    const mic = installFakeBrowserMicrophone();
    const outputMute = createFakeOutputMute();

    const view = render(
      <I18nextProvider i18n={i18n}>
        <DictationProbe targetKey="first" outputMute={outputMute} />
      </I18nextProvider>,
    );

    // 1. Cancel restores mute.
    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    expect(outputMute.calls).toEqual(["mute"]);
    await act(async () => {
      await latestHandle.current!.cancelDictation();
    });
    expect(outputMute.calls).toEqual(["mute", "restore"]);

    // 2. Unexpected microphone track end (e.g. USB unplug) restores mute automatically.
    outputMute.calls.length = 0;
    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    expect(outputMute.calls).toEqual(["mute"]);
    await act(async () => {
      mic.endTrack();
    });
    expect(outputMute.calls).toEqual(["mute", "restore"]);

    // 3. Target switch while recording restores mute.
    outputMute.calls.length = 0;
    await act(async () => {
      await latestHandle.current!.startDictation();
    });
    expect(outputMute.calls).toEqual(["mute"]);
    await act(async () => {
      view.rerender(
        <I18nextProvider i18n={i18n}>
          <DictationProbe targetKey="second" outputMute={outputMute} />
        </I18nextProvider>,
      );
    });
    expect(outputMute.calls).toEqual(["mute", "restore"]);
  });
});
