// @vitest-environment jsdom
import type React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SPACING } from "@/styles/theme";
import { PageLayout as PreloadedPageLayout } from "./index";

// Warm Vite's transform cache at file load so per-platform vi.resetModules() stays fast.
void PreloadedPageLayout;

const platform = vi.hoisted(() => ({ os: "ios" }));

vi.mock("react-native", async (importOriginal) => {
  const original = await importOriginal<typeof import("react-native")>();
  return {
    ...original,
    Platform: {
      ...original.Platform,
      get OS() {
        return platform.os;
      },
    },
    ScrollView: ({ children }: { children: React.ReactNode }) => (
      <section data-scroll="plain">{children}</section>
    ),
  };
});
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAwareScrollView: ({
    children,
    bottomOffset,
  }: {
    children: React.ReactNode;
    bottomOffset?: number;
  }) => (
    <section data-scroll="keyboard-aware" data-offset={bottomOffset}>
      {children}
    </section>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 20, left: 0, right: 0 }),
}));
vi.mock("@/constants/layout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/constants/layout")>()),
  useIsCompactFormFactor: () => true,
}));
vi.mock("@/components/headers/back-header", () => ({ BackHeader: () => null }));
vi.mock("@/components/headers/menu-header", () => ({ MenuHeader: () => null }));
vi.mock("@/components/ui/press-highlight", () => ({ PressHighlight: () => null }));

async function renderLayoutFor(os: "ios" | "android" | "web") {
  platform.os = os;
  vi.resetModules();
  const { PageLayout } = await import("./index");
  return renderToStaticMarkup(
    <PageLayout>
      <span>Settings fields</span>
    </PageLayout>,
  );
}

describe("PageLayout keyboard-aware scrolling", () => {
  it("uses KeyboardAwareScrollView with bottomOffset on iOS", async () => {
    const html = await renderLayoutFor("ios");
    expect(html).toContain(`data-scroll="keyboard-aware" data-offset="${SPACING[4]}"`);
    expect(html).toContain("Settings fields");
  });

  it("uses KeyboardAwareScrollView with bottomOffset on Android", async () => {
    const html = await renderLayoutFor("android");
    expect(html).toContain(`data-scroll="keyboard-aware" data-offset="${SPACING[4]}"`);
  });

  it("uses plain ScrollView on web", async () => {
    const html = await renderLayoutFor("web");
    expect(html).toContain('data-scroll="plain"');
    expect(html).not.toContain("data-offset=");
  });
});
