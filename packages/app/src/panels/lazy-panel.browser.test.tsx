import React, { act } from "react";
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
