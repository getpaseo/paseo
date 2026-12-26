import React, {
  act,
  useCallback,
  useEffect,
  useState,
  type ChangeEvent,
  type ReactNode,
} from "react";
import { View } from "react-native";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { layoutDelivery } from "@/test/resize";
import { ComposerDock } from "./index";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WIDE_FRAME_STYLE = { width: 950, height: 669 };
const COMPACT_FRAME_STYLE = { width: 466, height: 678 };
const PROBE_STYLES = {
  setup: { height: 120 },
  composer: { height: 96 },
};

interface LifecycleCounts {
  mounts: number;
  unmounts: number;
}

const probeCounts = new Map<string, LifecycleCounts>();

function getProbeCounts(testID: string): LifecycleCounts {
  let counts = probeCounts.get(testID);
  if (!counts) {
    counts = { mounts: 0, unmounts: 0 };
    probeCounts.set(testID, counts);
  }
  return counts;
}

function StatefulSlotProbe({
  testID,
  size,
  withDraftInput = false,
}: {
  testID: string;
  size?: keyof typeof PROBE_STYLES;
  withDraftInput?: boolean;
}) {
  const [draft, setDraft] = useState("initial");
  const handleChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    setDraft(event.target.value);
  }, []);

  useEffect(() => {
    const counts = getProbeCounts(testID);
    counts.mounts += 1;
    return () => {
      counts.unmounts += 1;
    };
  }, [testID]);

  return (
    <View testID={testID} style={size ? PROBE_STYLES[size] : undefined}>
      {withDraftInput ? (
        <textarea data-testid={`${testID}-input`} value={draft} onChange={handleChange} />
      ) : null}
    </View>
  );
}

describe("ComposerDock on web", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    probeCounts.clear();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  function renderDock(options: {
    centered: boolean;
    fullscreen: boolean;
    frameStyle: { width: number; height: number };
    content: ReactNode;
    composer: ReactNode;
    overlay?: ReactNode;
  }) {
    act(() =>
      root.render(
        <View style={options.frameStyle}>
          <ComposerDock centered={options.centered} fullscreen={options.fullscreen}>
            {options.content}
            {options.composer}
            {options.overlay}
          </ComposerDock>
        </View>,
      ),
    );
  }

  const settleLayout = () => act(() => layoutDelivery(host));

  it("preserves child identity and draft state when centered flips true and false", async () => {
    const content = <StatefulSlotProbe testID="setup-probe" size="setup" />;
    const composer = <StatefulSlotProbe testID="composer-probe" size="composer" withDraftInput />;
    const overlay = <StatefulSlotProbe testID="overlay-probe" />;

    renderDock({
      centered: true,
      fullscreen: false,
      frameStyle: WIDE_FRAME_STYLE,
      content,
      composer,
      overlay,
    });
    await settleLayout();

    const inputBefore = host.querySelector<HTMLTextAreaElement>(
      '[data-testid="composer-probe-input"]',
    )!;
    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!;
      valueSetter.call(inputBefore, "keep web draft");
      inputBefore.dispatchEvent(new Event("input", { bubbles: true }));
      inputBefore.setSelectionRange(5, 8);
    });

    renderDock({
      centered: false,
      fullscreen: false,
      frameStyle: COMPACT_FRAME_STYLE,
      content,
      composer,
      overlay,
    });
    await settleLayout();

    const inputAfterCompact = host.querySelector<HTMLTextAreaElement>(
      '[data-testid="composer-probe-input"]',
    )!;
    expect(inputAfterCompact).toBe(inputBefore);
    expect(inputAfterCompact.value).toBe("keep web draft");
    expect(inputAfterCompact.selectionStart).toBe(5);
    expect(inputAfterCompact.selectionEnd).toBe(8);
    expect(getProbeCounts("composer-probe")).toEqual({ mounts: 1, unmounts: 0 });
    expect(getProbeCounts("setup-probe")).toEqual({ mounts: 1, unmounts: 0 });
    expect(getProbeCounts("overlay-probe")).toEqual({ mounts: 1, unmounts: 0 });

    renderDock({
      centered: true,
      fullscreen: false,
      frameStyle: WIDE_FRAME_STYLE,
      content,
      composer,
      overlay,
    });
    await settleLayout();

    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="composer-probe-input"]')).toBe(
      inputBefore,
    );
    expect(getProbeCounts("composer-probe")).toEqual({ mounts: 1, unmounts: 0 });
    expect(getProbeCounts("setup-probe")).toEqual({ mounts: 1, unmounts: 0 });
    expect(getProbeCounts("overlay-probe")).toEqual({ mounts: 1, unmounts: 0 });
  });
});
