// @vitest-environment jsdom
import type React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SPACING } from "@/styles/theme";
import { PageLayout } from "./index";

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

beforeEach(() => {
  platform.os = "ios";
});

function renderLayout() {
  return renderToStaticMarkup(
    <PageLayout>
      <span>Settings fields</span>
    </PageLayout>,
  );
}

describe("PageLayout keyboard-aware scrolling", () => {
  it("uses KeyboardAwareScrollView with bottomOffset on iOS", () => {
    expect(renderLayout()).toContain(`data-scroll="keyboard-aware" data-offset="${SPACING[4]}"`);
    expect(renderLayout()).toContain("Settings fields");
  });

  it("uses KeyboardAwareScrollView with bottomOffset on Android", () => {
    platform.os = "android";
    expect(renderLayout()).toContain(`data-scroll="keyboard-aware" data-offset="${SPACING[4]}"`);
  });

  it("uses plain ScrollView on web", () => {
    platform.os = "web";
    expect(renderLayout()).toContain('data-scroll="plain"');
  });
});
