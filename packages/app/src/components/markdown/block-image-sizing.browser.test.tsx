import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { preloadMarkdownParser } from "react-native-enriched-markdown";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import { MarkdownRenderer } from "./renderer";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOOP_TOAST = { show: () => () => {}, copied: () => {}, error: () => {} };

function pngDataUrl(width: number, height: number, color: string): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Expected a 2D canvas");
  context.fillStyle = color;
  context.fillRect(0, 0, width, height);
  return canvas.toDataURL("image/png");
}

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  await preloadMarkdownParser();
  container = document.createElement("div");
  container.style.width = "420px";
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderMarkdown(text: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <I18nextProvider i18n={i18n}>
          <ToastApiProvider api={NOOP_TOAST}>
            <MarkdownRenderer text={text} compact />
          </ToastApiProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    ),
  );
}

async function waitForImages(
  sizes: readonly (readonly [number, number])[],
): Promise<HTMLImageElement[]> {
  let images: HTMLImageElement[] = [];
  await expect
    .poll(
      () => {
        images = Array.from(container.querySelectorAll<HTMLImageElement>("img"));
        return (
          images.length === sizes.length &&
          images.every(
            (image, index) =>
              image.complete &&
              image.naturalWidth === sizes[index]![0] &&
              image.naturalHeight === sizes[index]![1],
          )
        );
      },
      { timeout: 5000 },
    )
    .toBe(true);
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  return images;
}

describe("block image sizing", () => {
  it("keeps a small standalone image at its own size and caps a screenshot preview", async () => {
    const icon = pngDataUrl(16, 16, "#16a34a");
    const screenshot = pngDataUrl(400, 1000, "#2563eb");
    renderMarkdown(
      `Looks good.\n\n![check](<${icon}>)\n\n![screenshot](<${screenshot}>)\n\nReady to merge.`,
    );
    const images = await waitForImages([
      [16, 16],
      [400, 1000],
    ]);
    const iconRect = images[0]!.getBoundingClientRect();
    const screenshotRect = images[1]!.getBoundingClientRect();

    expect(Math.round(iconRect.width)).toBe(16);
    expect(Math.round(iconRect.height)).toBe(16);
    expect(Math.round(screenshotRect.height)).toBe(320);
    expect(Math.round(screenshotRect.width)).toBe(128);
  });
});
