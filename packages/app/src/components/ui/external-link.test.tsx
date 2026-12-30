import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExternalLink } from "./external-link";

const captured = vi.hoisted(() => ({
  style: undefined as unknown,
  accessibilityRole: undefined as unknown,
}));

vi.mock("react-native", () => ({
  Pressable: (props: {
    style?: unknown;
    accessibilityRole?: unknown;
    children?: React.ReactNode | ((state: { hovered?: boolean }) => React.ReactNode);
  }) => {
    captured.style = props.style;
    captured.accessibilityRole = props.accessibilityRole;
    return typeof props.children === "function"
      ? props.children({ hovered: false })
      : props.children;
  },
  Text: ({ children }: { children?: React.ReactNode }) => children ?? null,
  View: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: (theme: unknown) => Record<string, unknown>) =>
      factory({
        colors: { foregroundMuted: "#666", foreground: "#111" },
        spacing: { 1: 4 },
        fontSize: { sm: 12, base: 14 },
      }),
  },
  withUnistyles: (component: unknown) => component,
}));

vi.mock("lucide-react-native/icons/arrow-up-right", () => ({
  default: () => null,
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children?: React.ReactNode }) => children ?? null,
  TooltipContent: ({ children }: { children?: React.ReactNode }) => children ?? null,
  TooltipTrigger: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

vi.mock("@/utils/open-external-url", () => ({
  openExternalUrl: vi.fn(),
}));

afterEach(() => {
  captured.style = undefined;
  captured.accessibilityRole = undefined;
  vi.unstubAllGlobals();
});

describe("ExternalLink", () => {
  it("sets cursor pointer directly on the link Pressable for non-web renderers such as GPUI", () => {
    vi.stubGlobal("React", React);

    renderToStaticMarkup(<ExternalLink href="https://paseo.sh/docs" label="Docs" />);

    expect(captured.accessibilityRole).toBe("link");
    expect(captured.style).toMatchObject({ cursor: "pointer" });
  });
});
