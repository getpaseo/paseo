import { act, useCallback, useEffect, useState, type ChangeEvent, type ReactNode } from "react";
import { View } from "react-native";
import { expect } from "vitest";

export const WIDE_FRAME_STYLE = { width: 950, height: 669 };
export const COMPACT_FRAME_STYLE = { width: 466, height: 678 };

const PROBE_STYLES = {
  setup: { height: 120 },
  composer: { height: 96 },
};

export interface LifecycleCounts {
  mounts: number;
  unmounts: number;
}

const probeCounts = new Map<string, LifecycleCounts>();

export function resetProbeCounts() {
  probeCounts.clear();
}

export function getProbeCounts(testID: string): LifecycleCounts {
  let counts = probeCounts.get(testID);
  if (!counts) {
    counts = { mounts: 0, unmounts: 0 };
    probeCounts.set(testID, counts);
  }
  return counts;
}

export function StatefulSlotProbe({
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

export interface DockRenderOptions {
  centered: boolean;
  fullscreen: boolean;
  frameStyle: { width: number; height: number };
  content: ReactNode;
  composer: ReactNode;
  overlay?: ReactNode;
}

/**
 * Shared transition assertions across native and web ComposerDock implementations:
 * verifies DOM node identity, draft text, cursor selection, and zero remounts
 * when crossing centered <-> inline in both directions.
 */
export async function assertDraftPreservedAcrossCenteredTransitions(options: {
  host: HTMLElement;
  renderDock: (renderOptions: DockRenderOptions) => void;
  settleLayout: () => Promise<void>;
}) {
  const { host, renderDock, settleLayout } = options;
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
  expect(inputBefore).not.toBeNull();
  act(() => {
    const valueSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!;
    valueSetter.call(inputBefore, "keep this draft across fold");
    inputBefore.dispatchEvent(new Event("input", { bubbles: true }));
    inputBefore.setSelectionRange(5, 15);
  });
  expect(inputBefore.value).toBe("keep this draft across fold");
  expect(inputBefore.selectionStart).toBe(5);
  expect(inputBefore.selectionEnd).toBe(15);

  const assertPreserved = () => {
    const input = host.querySelector<HTMLTextAreaElement>('[data-testid="composer-probe-input"]')!;
    expect(input).toBe(inputBefore);
    expect(input.value).toBe("keep this draft across fold");
    expect(input.selectionStart).toBe(5);
    expect(input.selectionEnd).toBe(15);
    expect(getProbeCounts("composer-probe")).toEqual({ mounts: 1, unmounts: 0 });
    expect(getProbeCounts("setup-probe")).toEqual({ mounts: 1, unmounts: 0 });
    expect(getProbeCounts("overlay-probe")).toEqual({ mounts: 1, unmounts: 0 });
  };

  // Flip centered true -> false (crossing compact/wide breakpoint into compact).
  renderDock({
    centered: false,
    fullscreen: false,
    frameStyle: COMPACT_FRAME_STYLE,
    content,
    composer,
    overlay,
  });
  await settleLayout();
  assertPreserved();

  // Flip centered false -> true (crossing back into wide/centered).
  renderDock({
    centered: true,
    fullscreen: false,
    frameStyle: WIDE_FRAME_STYLE,
    content,
    composer,
    overlay,
  });
  await settleLayout();
  assertPreserved();
}
