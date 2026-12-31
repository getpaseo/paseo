import React, { act, useCallback, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { persistAttachmentFromBlob } from "@/attachments/service";
import { SafeAreaInsetsContext, SafeAreaProvider } from "react-native-safe-area-context";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { WindowLayoutProvider } from "@/window-layout";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { RetainedChatContent as NativeChatContent } from "@/panels/retained-chat-content.native";
import { RetainedChatContent as WebChatContent } from "@/panels/retained-chat-content.web";
import { CoreRegistriesProvider, createRecordingCoreRegistries } from "@/core-actions/testing";
import { useKeyboardShortcuts } from "@/keyboard/use-shortcuts";
import { AttachmentLightbox, type ImageLightboxSource } from "./attachment-lightbox";

interface FrameSample {
  image: { x: number; y: number; width: number; height: number } | null;
  error: boolean;
}

function nextFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}

function createPng(width: number, height: number): Promise<Blob> {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D context unavailable");
  context.fillStyle = "#3a7";
  context.fillRect(0, 0, width, height);
  return canvas.convertToBlob({ type: "image/png" });
}

function noop() {}

function isPainted(element: Element): boolean {
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (Number(getComputedStyle(node).opacity) === 0) return false;
  }
  return true;
}

/** What the next paint will show: the visible lightbox image box, and whether the error is up. */
function sampleFrame(): FrameSample {
  const image = document.querySelector('[data-testid="attachment-lightbox-image"]');
  const rect = image?.getBoundingClientRect();
  const visible = image && rect && rect.width > 0 && rect.height > 0 && isPainted(image);
  return {
    image: visible
      ? {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        }
      : null,
    error: (document.body.textContent ?? "").includes("Couldn't load image"),
  };
}

/** Samples every frame from the open until the image has held one box for 20 frames. */
async function recordOpening(open: () => void): Promise<FrameSample[]> {
  const samples: FrameSample[] = [];
  open();
  let stableFrames = 0;
  for (let frame = 0; frame < 300 && stableFrames < 20; frame += 1) {
    await nextFrame();
    const sample = sampleFrame();
    const previous = samples.at(-1);
    stableFrames =
      sample.image && JSON.stringify(sample.image) === JSON.stringify(previous?.image)
        ? stableFrames + 1
        : 0;
    samples.push(sample);
  }
  return samples;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  act(() => root.unmount());
  document.body.replaceChildren();
  if (window.innerWidth !== 1280 || window.innerHeight !== 800) {
    await page.viewport(1280, 800);
  }
  vi.unstubAllGlobals();
});

function renderLightbox(source: ImageLightboxSource | null) {
  root.render(
    <CoreRegistriesProvider>
      <SafeAreaProvider>
        <WindowLayoutProvider>
          <AttachmentLightbox source={source} onClose={noop} />
        </WindowLayoutProvider>
      </SafeAreaProvider>
    </CoreRegistriesProvider>,
  );
}

async function expectOpeningPaintsOnlyTheFittedImage(source: ImageLightboxSource) {
  const samples = await recordOpening(() => renderLightbox(source));
  const fitted = samples.at(-1)?.image;

  expect(fitted, "the image never settled").toBeTruthy();
  expect(samples.filter((sample) => sample.error)).toEqual([]);
  expect(
    samples.filter(
      (sample) => sample.image && JSON.stringify(sample.image) !== JSON.stringify(fitted),
    ),
  ).toEqual([]);
}

describe("AttachmentLightbox opening in the browser", () => {
  it("paints the fitted attachment image as its first image frame", async () => {
    const metadata = await persistAttachmentFromBlob({
      blob: await createPng(2400, 1600),
      mimeType: "image/png",
      fileName: "screenshot.png",
    });

    await expectOpeningPaintsOnlyTheFittedImage({ type: "attachment", metadata });
  });

  it("paints only the fitted image when the same attachment opens again", async () => {
    const metadata = await persistAttachmentFromBlob({
      blob: await createPng(2400, 1600),
      mimeType: "image/png",
      fileName: "screenshot.png",
    });
    const source: ImageLightboxSource = { type: "attachment", metadata };

    await expectOpeningPaintsOnlyTheFittedImage(source);
    await act(async () => renderLightbox(null));
    await expectOpeningPaintsOnlyTheFittedImage(source);
  });

  it("shows an image the browser reports no natural size for", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0"></svg>';
    const uri = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));

    await expectOpeningPaintsOnlyTheFittedImage({ type: "uri", uri });
  });

  it("paints the fitted timeline image as its first image frame", async () => {
    const uri = URL.createObjectURL(await createPng(2400, 1600));

    await expectOpeningPaintsOnlyTheFittedImage({ type: "uri", uri });
  });
});

let openImage: (() => void) | null = null;

function ThreadWithImage({ uri }: { uri: string }) {
  const [source, setSource] = useState<ImageLightboxSource | null>(null);
  openImage = () => setSource({ type: "uri", uri });
  const close = useCallback(() => setSource(null), []);
  return <AttachmentLightbox source={source} onClose={close} />;
}

function isLightboxShown(): boolean {
  return document.querySelector('[data-testid="attachment-lightbox-backdrop"]') !== null;
}

function ChatShortcuts() {
  useKeyboardShortcuts({
    enabled: true,
    isMobile: false,
    badgeModifierKey: null,
    claimKeyDown: () => false,
    keyUp: noop,
    blur: noop,
    handled: noop,
  });
  return null;
}

function pressEscape(repeat = false) {
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      bubbles: true,
      cancelable: true,
      repeat,
    }),
  );
}

it("keeps the agent running when the Escape press that closed the image repeats", async () => {
  const registries = createRecordingCoreRegistries();
  const uri = URL.createObjectURL(await createPng(400, 300));
  try {
    await act(async () => {
      root.render(
        <CoreRegistriesProvider registries={registries}>
          <SafeAreaProvider>
            <WindowLayoutProvider>
              <ChatShortcuts />
              <ThreadWithImage uri={uri} />
            </WindowLayoutProvider>
          </SafeAreaProvider>
        </CoreRegistriesProvider>,
      );
    });
    await act(async () => openImage?.());
    expect(isLightboxShown()).toBe(true);

    act(() => pressEscape());
    expect(isLightboxShown()).toBe(false);
    expect(registries.ranIds()).toEqual([]);

    act(() => pressEscape(true));
    expect(registries.ranIds()).toEqual([]);

    act(() => pressEscape());
    expect(registries.ranIds()).toEqual(["paseo.agent.interrupt"]);
  } finally {
    URL.revokeObjectURL(uri);
  }
});

describe("AttachmentLightbox when its chat leaves the screen", () => {
  for (const [platform, ChatContent] of [
    ["web", WebChatContent],
    ["native", NativeChatContent],
  ] as const) {
    it(`closes on ${platform} when another session takes over, and stays closed on return`, async () => {
      const uri = URL.createObjectURL(await createPng(400, 300));
      const showThread = (active: boolean) =>
        root.render(
          <CoreRegistriesProvider>
            <SafeAreaProvider>
              <WindowLayoutProvider>
                <RetainedPanelActivity active={active}>
                  <ChatContent>
                    <ThreadWithImage uri={uri} />
                  </ChatContent>
                </RetainedPanelActivity>
              </WindowLayoutProvider>
            </SafeAreaProvider>
          </CoreRegistriesProvider>,
        );
      await act(async () => showThread(true));
      await act(async () => openImage?.());
      expect(isLightboxShown()).toBe(true);

      await act(async () => showThread(false));
      expect(isLightboxShown()).toBe(false);

      await act(async () => showThread(true));
      expect(isLightboxShown()).toBe(false);
    });
  }
});

function renderLightboxWithInsets(
  source: ImageLightboxSource | null,
  insets: { top: number; right: number; bottom: number; left: number },
) {
  root.render(
    <CoreRegistriesProvider>
      <SafeAreaInsetsContext.Provider value={insets}>
        <WindowLayoutProvider>
          <AttachmentLightbox source={source} onClose={noop} />
        </WindowLayoutProvider>
      </SafeAreaInsetsContext.Provider>
    </CoreRegistriesProvider>,
  );
}

describe("AttachmentLightbox content-area clamping on folded Duo", () => {
  for (const pose of [
    {
      name: "folded portrait (466x678, right inset 84)",
      width: 466,
      height: 678,
      insets: { top: 26, right: 84, bottom: 26, left: 0 },
      contentArea: { x: 0, width: 382 },
    },
    {
      name: "folded landscape (678x466, left inset 84)",
      width: 678,
      height: 466,
      insets: { top: 26, right: 0, bottom: 26, left: 84 },
      contentArea: { x: 84, width: 594 },
    },
  ]) {
    it(`keeps backdrop full-window and toolbar inside contentArea on ${pose.name}`, async () => {
      await page.viewport(pose.width, pose.height);
      const uri = URL.createObjectURL(await createPng(400, 300));
      await act(async () => renderLightboxWithInsets({ type: "uri", uri }, pose.insets));

      await expect
        .poll(() => document.querySelector('[data-testid="attachment-lightbox-close"]') !== null)
        .toBe(true);
      const backdrop = document.querySelector(
        '[data-testid="attachment-lightbox-backdrop"]',
      ) as HTMLElement;
      const closeButton = document.querySelector(
        '[data-testid="attachment-lightbox-close"]',
      ) as HTMLElement;

      const backdropRect = backdrop.getBoundingClientRect();
      const closeRect = closeButton.getBoundingClientRect();

      expect(Math.round(backdropRect.left)).toBe(0);
      expect(Math.round(backdropRect.width)).toBe(pose.width);
      expect(closeRect.left).toBeGreaterThanOrEqual(pose.contentArea.x);
      expect(closeRect.right).toBeLessThanOrEqual(pose.contentArea.x + pose.contentArea.width);
    });
  }
});
