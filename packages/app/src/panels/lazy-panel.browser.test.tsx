import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { RenderErrorBoundary } from "@/components/render-error-boundary";
import { createLazyPanel as createNativeLazyPanel } from "./lazy-panel.native";
import { createLazyPanel } from "./lazy-panel.web";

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

it("shows the fallback while the panel loads, then the panel", async () => {
  const Panel = createLazyPanel(async () => () => <p>terminal ready</p>, <p>loading terminal</p>);

  renderInPanelBoundary(<Panel />);

  await expect.element(page.getByText("terminal ready")).toBeVisible();
});

it("starts a new download when Retry is pressed after the first one failed", async () => {
  let downloads = 0;
  const Panel = createLazyPanel(
    async () => {
      downloads += 1;
      if (downloads === 1) {
        throw new Error("network down");
      }
      return () => <p>terminal ready</p>;
    },
    <p>loading terminal</p>,
  );

  renderInPanelBoundary(<Panel />);
  await expect.element(page.getByText("network down")).toBeVisible();

  await page.getByRole("button", { name: "Retry" }).click();

  await expect.element(page.getByText("terminal ready")).toBeVisible();
  expect(downloads).toBe(2);
});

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

const PENDING_FOREVER = () => new Promise<never>(() => {});

it("web: closing a panel that is still loading detaches its fallback from a suspended boundary", async () => {
  const { fallback, detachedUnderSuspendedBoundary } = trackedFallback();
  const Panel = createLazyPanel(PENDING_FOREVER, fallback);

  renderInPanelBoundary(<Panel />);
  await expect.element(page.getByText("loading terminal")).toBeVisible();
  act(() => root.render(null));

  expect(detachedUnderSuspendedBoundary).toEqual([true]);
});

it("native: closing a panel that is still loading never detaches a node from a suspended boundary", async () => {
  const { fallback, detachedUnderSuspendedBoundary } = trackedFallback();
  const Panel = createNativeLazyPanel(PENDING_FOREVER, fallback);

  renderInPanelBoundary(<Panel />);
  await expect.element(page.getByText("loading terminal")).toBeVisible();
  act(() => root.render(null));

  expect(detachedUnderSuspendedBoundary).toEqual([false]);
});

it("native: shows the fallback while the panel loads, then the panel", async () => {
  let finishLoading: (panel: () => React.ReactElement) => void = () => {};
  const Panel = createNativeLazyPanel(
    () =>
      new Promise<() => React.ReactElement>((resolve) => {
        finishLoading = resolve;
      }),
    <p>loading terminal</p>,
  );

  renderInPanelBoundary(<Panel />);
  await expect.element(page.getByText("loading terminal")).toBeVisible();
  await act(async () => finishLoading(() => <p>terminal ready</p>));

  await expect.element(page.getByText("terminal ready")).toBeVisible();
  expect(page.getByText("loading terminal").query()).toBeNull();
});

it("native: starts a new download when Retry is pressed after the first one failed", async () => {
  let downloads = 0;
  const Panel = createNativeLazyPanel(
    async () => {
      downloads += 1;
      if (downloads === 1) {
        throw new Error("network down");
      }
      return () => <p>terminal ready</p>;
    },
    <p>loading terminal</p>,
  );

  renderInPanelBoundary(<Panel />);
  await expect.element(page.getByText("network down")).toBeVisible();

  await page.getByRole("button", { name: "Retry" }).click();

  await expect.element(page.getByText("terminal ready")).toBeVisible();
  expect(downloads).toBe(2);
});

it("native: a panel that mounts while another instance is loading shows the panel once it loads", async () => {
  let finishLoading: (panel: () => React.ReactElement) => void = () => {};
  // Rendering the fallback finishes the download, so it lands after the second instance
  // renders and before that instance's effects run.
  function FinishDownloadWhileRendering() {
    finishLoading(() => <p>terminal ready</p>);
    return <p>loading terminal</p>;
  }
  const Panel = createNativeLazyPanel(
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
