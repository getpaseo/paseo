import React, { act, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { RenderErrorBoundary } from "@/components/render-error-boundary";
import { createLazyPanel } from "./lazy-panel";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const NO_RESET_KEYS: readonly unknown[] = [];

function ignoreError() {}

function renderRetryableError(message: string, retry: () => void) {
  return (
    <div>
      <p>{message}</p>
      <button type="button" onClick={retry}>
        Retry
      </button>
    </div>
  );
}

// The workspace wraps every panel in this boundary and offers Retry.
function renderInPanelBoundary(panel: React.ReactElement) {
  act(() =>
    root.render(
      <RenderErrorBoundary
        resetKeys={NO_RESET_KEYS}
        onError={ignoreError}
        renderError={renderRetryableError}
      >
        {panel}
      </RenderErrorBoundary>,
    ),
  );
}

// What Unistyles' ref cleanup asks of a node: is it inside a Suspense boundary that is showing its
// fallback? Unistyles `suspend()`s such a node instead of unlinking it, and the registry keeps a
// dangling ShadowNodeFamily once the tree is deleted. Same fiber walk, over react-dom's tree.
const SUSPENSE_COMPONENT_TAG = 13;

interface FiberLike {
  tag: number;
  memoizedState: unknown;
  return: FiberLike | null;
}

function isInsideSuspendedBoundary(node: Element): boolean {
  const key = Object.keys(node).find((name) => name.startsWith("__reactFiber$"));
  let fiber = key ? (node as unknown as Record<string, FiberLike>)[key] : null;
  while (fiber) {
    if (fiber.tag === SUSPENSE_COMPONENT_TAG && fiber.memoizedState !== null) {
      return true;
    }
    fiber = fiber.return;
  }
  return false;
}

function TrackedFallback({ detachments }: { detachments: boolean[] }) {
  const trackDetach = React.useCallback(
    (node: HTMLParagraphElement | null) => {
      if (!node) return undefined;
      return () => {
        detachments.push(isInsideSuspendedBoundary(node));
      };
    },
    [detachments],
  );
  return <p ref={trackDetach}>loading terminal</p>;
}

function trackedFallback() {
  const detachedUnderSuspendedBoundary: boolean[] = [];
  const fallback = <TrackedFallback detachments={detachedUnderSuspendedBoundary} />;
  return { fallback, detachedUnderSuspendedBoundary };
}

const NEVER_RESOLVING = new Promise<never>(() => {});
const PENDING_FOREVER = () => NEVER_RESOLVING;

function AlwaysSuspend(): React.ReactElement {
  throw NEVER_RESOLVING;
}

function TerminalReady() {
  return <p>terminal ready</p>;
}

function burnRenderMs(durationMs: number) {
  const start = performance.now();
  while (performance.now() - start < durationMs) {
    // Busy-wait between fibers so React 19 concurrent RetryLane time-slicing yields at 5 ms.
  }
}

it("shows the fallback while the panel loads, then the panel", async () => {
  let finishLoading: (panel: () => React.ReactElement) => void = () => {};
  const Panel = createLazyPanel(
    () =>
      new Promise<() => React.ReactElement>((resolve) => {
        finishLoading = resolve;
      }),
    <p>loading terminal</p>,
  );

  renderInPanelBoundary(<Panel />);
  await expect.element(page.getByText("loading terminal")).toBeVisible();
  await act(async () => finishLoading(TerminalReady));

  await expect.element(page.getByText("terminal ready")).toBeVisible();
  expect(page.getByText("loading terminal").query()).toBeNull();
});

it("starts a new download when Retry is pressed after the first one failed", async () => {
  let downloads = 0;
  const Panel = createLazyPanel(
    async () => {
      downloads += 1;
      if (downloads === 1) {
        throw new Error("network down");
      }
      return TerminalReady;
    },
    <p>loading terminal</p>,
  );

  renderInPanelBoundary(<Panel />);
  await expect.element(page.getByText("network down")).toBeVisible();

  await page.getByRole("button", { name: "Retry" }).click();

  await expect.element(page.getByText("terminal ready")).toBeVisible();
  expect(downloads).toBe(2);
});

it("never detaches a loading fallback from a suspended boundary", async () => {
  const control = trackedFallback();
  act(() =>
    root.render(
      <Suspense fallback={control.fallback}>
        <AlwaysSuspend />
      </Suspense>,
    ),
  );
  await expect.element(page.getByText("loading terminal")).toBeVisible();
  act(() => root.render(null));
  expect(control.detachedUnderSuspendedBoundary).toEqual([true]);

  const { fallback, detachedUnderSuspendedBoundary } = trackedFallback();
  const Panel = createLazyPanel(PENDING_FOREVER, fallback);

  renderInPanelBoundary(<Panel />);
  await expect.element(page.getByText("loading terminal")).toBeVisible();
  act(() => root.render(null));

  expect(detachedUnderSuspendedBoundary).toEqual([false]);
});

it("deduplicates concurrent loads and reveals all mounted instances once loaded", async () => {
  let downloads = 0;
  let finishLoading: (panel: () => React.ReactElement) => void = () => {};
  const Panel = createLazyPanel(
    () => {
      downloads += 1;
      return new Promise<() => React.ReactElement>((resolve) => {
        finishLoading = resolve;
      });
    },
    <p>loading terminal</p>,
  );

  renderInPanelBoundary(
    <>
      <Panel key="first" />
      <Panel key="second" />
    </>,
  );

  expect(downloads).toBe(1);
  await act(async () => finishLoading(() => <p>terminal ready</p>));
  await expect.poll(() => page.getByText("terminal ready").elements().length).toBe(2);
});

it("shows the panel in an instance that mounts while another finishes loading", async () => {
  let finishLoading: (panel: () => React.ReactElement) => void = () => {};
  // Rendering the fallback finishes the download, so it lands after the second instance
  // renders and before that instance's effects run.
  function FinishDownloadWhileRendering() {
    finishLoading(() => <p>terminal ready</p>);
    return <p>loading terminal</p>;
  }
  const Panel = createLazyPanel(
    () =>
      new Promise<() => React.ReactElement>((resolve) => {
        finishLoading = resolve;
      }),
    <FinishDownloadWhileRendering />,
  );

  renderInPanelBoundary(<Panel key="first" />);
  await expect.element(page.getByText("loading terminal")).toBeVisible();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  root.render(
    <RenderErrorBoundary
      resetKeys={NO_RESET_KEYS}
      onError={ignoreError}
      renderError={renderRetryableError}
    >
      <Panel key="first" />
      <Panel key="second" />
    </RenderErrorBoundary>,
  );

  await expect.poll(() => page.getByText("terminal ready").elements().length).toBe(2);
});

it("resolves a lazy panel while a sibling external store streams continuously", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);

  let version = 0;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const getSnapshot = () => version;

  function StreamingSibling() {
    const count = React.useSyncExternalStore(subscribe, getSnapshot);
    return <p>chunk {count}</p>;
  }

  let resolvePanel!: (panel: () => React.ReactElement) => void;
  const Panel = createLazyPanel(
    () =>
      new Promise<() => React.ReactElement>((resolve) => {
        resolvePanel = resolve;
      }),
    <p>loading settings</p>,
  );

  root.render(
    <>
      <StreamingSibling />
      <Panel />
    </>,
  );

  await expect.element(page.getByText("loading settings")).toBeVisible();

  let streaming = true;
  let rafId = 0;
  const pump = () => {
    if (!streaming) return;
    version += 1;
    listeners.forEach((listener) => listener());
    rafId = requestAnimationFrame(pump);
  };
  rafId = requestAnimationFrame(pump);

  function BusySection({ index }: { index: number }) {
    burnRenderMs(2);
    return <span data-section={index} />;
  }

  function RealisticSettingsPanel() {
    return (
      <div>
        {Array.from({ length: 12 }, (_, index) => (
          <BusySection key={index} index={index} />
        ))}
        <p>settings ready</p>
      </div>
    );
  }

  try {
    // Chunk finishes downloading while 60 Hz store updates are streaming.
    resolvePanel(RealisticSettingsPanel);
    await expect.element(page.getByText("settings ready"), { timeout: 1500 }).toBeVisible();
  } finally {
    streaming = false;
    cancelAnimationFrame(rafId);
  }
});
