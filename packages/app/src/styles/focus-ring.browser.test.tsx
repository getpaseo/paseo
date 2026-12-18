import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import Plus from "lucide-react-native/icons/plus";
import { PortalProvider } from "@gorhom/portal";
import { page, server, userEvent } from "vitest/browser";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n as testI18n } from "@/i18n/i18next";
import { Button } from "@/components/ui/button";
import { ExternalLink } from "@/components/ui/external-link";
import { FloatingButton } from "@/components/ui/floating-action-button";
import { Switch } from "@/components/ui/switch";
import { DictationOverlay } from "@/components/dictation-controls";
import { InlineReviewAddButton } from "@/review/surface";
import { FILLED_FOCUS_RING_TARGET_DATASET } from "@/styles/focus-ring";
import { lightTheme } from "@/styles/theme";

void testI18n;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const noop = () => {};

const CLIPPED_ROW_STYLE: ViewStyle = {
  flexDirection: "row",
  alignItems: "center",
  overflow: "hidden",
  height: 24,
  backgroundColor: lightTheme.colors.surface0,
};

const CLIPPED_CHEVRON_STYLE: ViewStyle = {
  width: 24,
  height: 24,
  borderRadius: 6,
  alignItems: "center",
  justifyContent: "center",
};

const STACK_STYLE: ViewStyle = { gap: 12, alignItems: "flex-start" };
const WIDE_STACK_STYLE: ViewStyle = { gap: 16, alignItems: "flex-start" };
const DICTATION_WRAP_STYLE: ViewStyle = { width: 320 };

const DISC_SEND_BUTTON_STYLE: ViewStyle = {
  width: 28,
  height: 28,
  borderRadius: 9999,
  alignItems: "center",
  justifyContent: "center",
};

const DISC_SEND_FILL_STYLE: ViewStyle = {
  width: 28,
  height: 28,
  borderRadius: 9999,
  backgroundColor: lightTheme.colors.accent,
  alignItems: "center",
  justifyContent: "center",
};

const CUSTOM_RING_BUTTON_STYLE: ViewStyle = {
  outlineWidth: 0,
  outlineColor: "transparent",
};

function extractInlineStyles(html: string): string {
  const matches = Array.from(html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi));
  return matches.map((match) => match[1] ?? "").join("\n");
}

function rgbStringFromHex(hex: string): string {
  const clean = hex.replace("#", "");
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return `rgb(${r}, ${g}, ${b})`;
}

function parseRgb(rgb: string): [number, number, number] {
  const [r, g, b] = rgb.match(/\d+/g)!.map(Number);
  return [r!, g!, b!];
}

async function decodePng(
  base64: string,
): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  const bitmap = await createImageBitmap(
    await (await fetch(`data:image/png;base64,${base64}`)).blob(),
  );
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(bitmap, 0, 0);
  return {
    data: ctx.getImageData(0, 0, bitmap.width, bitmap.height).data,
    width: bitmap.width,
    height: bitmap.height,
  };
}

async function measureSideRingCoverage(target: HTMLElement): Promise<{
  top: number;
  bottom: number;
  left: number;
  right: number;
}> {
  const [r, g, b] = parseRgb(getComputedStyle(target).outlineColor);
  const b64 = await page.screenshot({ element: target, base64: true, save: false });
  const { data, width, height } = await decodePng(b64);
  const band = Math.max(4, Math.ceil(Math.min(width, height) * 0.25));
  const isRing = (x: number, y: number) => {
    const i = (Math.round(y) * width + Math.round(x)) * 4;
    return Math.abs(data[i]! - r) + Math.abs(data[i + 1]! - g) + Math.abs(data[i + 2]! - b) < 60;
  };
  const span = (from: number, to: number) => {
    const out: number[] = [];
    for (let at = Math.ceil(from); at < Math.floor(to); at += 1) out.push(at);
    return out;
  };
  const cols = span(width * 0.25, width * 0.75);
  const rows = span(height * 0.25, height * 0.75);
  const frac = (xs: number[], fn: (v: number) => boolean) => xs.filter(fn).length / xs.length;
  const anyIn = (from: number, to: number, hit: (v: number) => boolean) => {
    for (let v = from; v < to; v += 1) if (hit(v)) return true;
    return false;
  };
  return {
    top: frac(cols, (x) => anyIn(0, band, (y) => isRing(x, y))),
    bottom: frac(cols, (x) => anyIn(height - band, height, (y) => isRing(x, y))),
    left: frac(rows, (y) => anyIn(0, band, (x) => isRing(x, y))),
    right: frac(rows, (y) => anyIn(width - band, width, (x) => isRing(x, y))),
  };
}

async function countPixelsMatching(target: HTMLElement, hexColor: string): Promise<number> {
  const [r, g, b] = parseRgb(rgbStringFromHex(hexColor));
  const b64 = await page.screenshot({ element: target, base64: true, save: false });
  const { data } = await decodePng(b64);
  let count = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (Math.abs(data[i]! - r) + Math.abs(data[i + 1]! - g) + Math.abs(data[i + 2]! - b) < 40) {
      count += 1;
    }
  }
  return count;
}

let indexCss = "";
let root: Root;
let container: HTMLDivElement;
let styleEl: HTMLStyleElement;

beforeAll(async () => {
  const html = await server.commands.readFile("public/index.html");
  indexCss = extractInlineStyles(html);
});

afterAll(() => {
  indexCss = "";
});

beforeEach(() => {
  vi.stubGlobal("React", React);
  styleEl = document.createElement("style");
  styleEl.textContent = indexCss;
  document.head.appendChild(styleEl);
  document.documentElement.style.setProperty("--colors-ring", lightTheme.colors.ring);
  document.documentElement.style.setProperty("--colors-surface0", lightTheme.colors.surface0);
});

afterEach(() => {
  if (root) {
    act(() => root.unmount());
  }
  container?.remove();
  styleEl?.remove();
  document.documentElement.style.removeProperty("--colors-ring");
  document.documentElement.style.removeProperty("--colors-surface0");
});

function mount(node: ReactNode): HTMLDivElement {
  container = document.createElement("div");
  container.style.padding = "24px";
  container.style.backgroundColor = lightTheme.colors.surface0;
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(<PortalProvider>{node}</PortalProvider>);
  });
  return container;
}

async function tabTo(target: HTMLElement, maxPresses = 16): Promise<void> {
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  try {
    for (let press = 0; press < maxPresses; press += 1) {
      if (document.activeElement === target) break;
      await userEvent.keyboard("{Tab}");
    }
  } finally {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
  expect(document.activeElement).toBe(target);
  expect(target.matches(":focus-visible")).toBe(true);
}

describe("Web global keyboard focus ring (public/index.html)", () => {
  it("draws all four sides inside controls hosted in overflow:hidden containers", async () => {
    mount(
      <View testID="clipped-row" style={CLIPPED_ROW_STYLE}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Toggle group"
          onPress={noop}
          testID="clipped-chevron"
          style={CLIPPED_CHEVRON_STYLE}
        >
          <Text>v</Text>
        </Pressable>
        <Text>Workspace title</Text>
      </View>,
    );

    const button = container.querySelector('[data-testid="clipped-chevron"]') as HTMLElement;
    await tabTo(button);

    const style = getComputedStyle(button);
    expect(style.outlineStyle).toBe("solid");
    expect(style.outlineWidth).toBe("2px");
    expect(style.outlineColor).toBe(rgbStringFromHex(lightTheme.colors.ring));
    expect(parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth)).toBeLessThanOrEqual(0);
    expect(style.outlineOffset).toBe("-2px");

    const sides = await measureSideRingCoverage(button);
    expect(Math.min(sides.top, sides.right, sides.bottom, sides.left)).toBeGreaterThanOrEqual(0.9);
  });

  it("paints a visible surface contrast band on filled buttons and child-disc buttons", async () => {
    mount(
      <View style={STACK_STYLE}>
        <Button variant="default" onPress={noop} testID="btn-default">
          Save
        </Button>
        <Button variant="destructive" onPress={noop} testID="btn-destructive">
          Delete
        </Button>
        <Button variant="secondary" onPress={noop} testID="btn-secondary">
          Cancel
        </Button>
        <FloatingButton
          icon={Plus}
          tone="primary"
          accessibilityLabel="New workspace"
          onPress={noop}
          testID="fab-primary"
        />
        <View testID="review-wrap">
          <InlineReviewAddButton onPress={noop} />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Send message"
          onPress={noop}
          testID="disc-send-button"
          style={DISC_SEND_BUTTON_STYLE}
        >
          <View
            testID="disc-send-fill"
            dataSet={FILLED_FOCUS_RING_TARGET_DATASET}
            style={DISC_SEND_FILL_STYLE}
          >
            <ArrowUp size={14} color={lightTheme.colors.accentForeground} />
          </View>
        </Pressable>
        <View testID="dictation-wrap" style={DICTATION_WRAP_STYLE}>
          <DictationOverlay
            volume={0}
            duration={5}
            isRecording={true}
            isProcessing={false}
            status="recording"
            onCancel={noop}
            onAccept={noop}
            onAcceptAndSend={noop}
          />
        </View>
      </View>,
    );

    const surfaceRgb = rgbStringFromHex(lightTheme.colors.surface0);
    const defaultBtn = container.querySelector('[data-testid="btn-default"]') as HTMLElement;
    const defaultSurfaceBefore = await countPixelsMatching(defaultBtn, lightTheme.colors.surface0);

    const reviewBtn = container.querySelector(
      '[data-testid="review-wrap"] [role="button"]',
    ) as HTMLElement;
    const dictationBtn = container.querySelector(
      '[data-testid="dictation-wrap"] [role="button"]',
    ) as HTMLElement;
    const filledTargets = [
      defaultBtn,
      container.querySelector('[data-testid="btn-destructive"]') as HTMLElement,
      container.querySelector('[data-testid="fab-primary"]') as HTMLElement,
      reviewBtn,
      dictationBtn,
    ];

    for (const target of filledTargets) {
      expect(target).not.toBeNull();
      await tabTo(target);
      const style = getComputedStyle(target);
      expect(style.outlineStyle).toBe("solid");
      expect(style.outlineWidth).toBe("2px");
      expect(style.outlineOffset).toBe("-2px");
      expect(style.boxShadow).toContain("inset");
      expect(style.boxShadow).toContain(surfaceRgb);
      if (target === defaultBtn) {
        const defaultSurfaceAfter = await countPixelsMatching(
          defaultBtn,
          lightTheme.colors.surface0,
        );
        expect(defaultSurfaceAfter - defaultSurfaceBefore).toBeGreaterThan(80);
      }
    }

    const discButton = container.querySelector('[data-testid="disc-send-button"]') as HTMLElement;
    const discFill = container.querySelector('[data-testid="disc-send-fill"]') as HTMLElement;
    const ringRgb = rgbStringFromHex(lightTheme.colors.ring);
    const discSurfaceBefore = await countPixelsMatching(discFill, lightTheme.colors.surface0);
    await tabTo(discButton);
    expect(getComputedStyle(discButton).outlineOffset).toBe("-2px");
    const discShadow = getComputedStyle(discFill).boxShadow;
    expect(discShadow).toContain("inset");
    expect(discShadow).toContain(ringRgb);
    expect(discShadow).toContain(surfaceRgb);
    const discSurfaceAfter = await countPixelsMatching(discFill, lightTheme.colors.surface0);
    expect(discSurfaceAfter - discSurfaceBefore).toBeGreaterThan(40);

    const secondary = container.querySelector('[data-testid="btn-secondary"]') as HTMLElement;
    await tabTo(secondary);
    expect(getComputedStyle(secondary).outlineOffset).toBe("-2px");
    expect(getComputedStyle(secondary).boxShadow).toBe("none");
  });

  it("keeps the focus ring outside tight text links and on Switch tracks", async () => {
    mount(
      <View style={WIDE_STACK_STYLE}>
        <a href="https://paseo.sh" data-testid="markdown-link">
          Docs link
        </a>
        <ExternalLink href="https://paseo.sh/docs" label="External docs" testID="external-link" />
        <Switch
          value={true}
          onValueChange={noop}
          accessibilityLabel="Toggle feature"
          testID="feature-switch"
        />
      </View>,
    );

    const anchor = container.querySelector('[data-testid="markdown-link"]') as HTMLElement;
    await tabTo(anchor);
    expect(getComputedStyle(anchor).outlineStyle).toBe("solid");
    expect(getComputedStyle(anchor).outlineOffset).toBe("2px");

    const extLink = container.querySelector('[data-testid="external-link"]') as HTMLElement;
    await tabTo(extLink);
    expect(getComputedStyle(extLink).outlineStyle).toBe("solid");
    expect(getComputedStyle(extLink).outlineOffset).toBe("2px");

    const switchControl = container.querySelector('[data-testid="feature-switch"]') as HTMLElement;
    await tabTo(switchControl);
    expect(getComputedStyle(switchControl).outlineStyle).toBe("none");
    const track = switchControl.querySelector('[data-switch-track="true"]') as HTMLElement;
    expect(getComputedStyle(track).outlineStyle).toBe("solid");
    expect(getComputedStyle(track).outlineWidth).toBe("2px");
    expect(getComputedStyle(track).outlineOffset).toBe("2px");
  });

  it("preserves component-level outlineWidth: 0 overrides", async () => {
    mount(
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Custom ring button"
        onPress={noop}
        testID="custom-ring-btn"
        style={CUSTOM_RING_BUTTON_STYLE}
      >
        <Text>Custom</Text>
      </Pressable>,
    );

    const customBtn = container.querySelector('[data-testid="custom-ring-btn"]') as HTMLElement;
    await tabTo(customBtn);
    expect(getComputedStyle(customBtn).outlineWidth).toBe("0px");
  });
});
