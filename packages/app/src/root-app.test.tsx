import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Metrics } from "react-native-safe-area-context";

const { receivedInitialMetrics, installRouteLeavePopStateGuard } = vi.hoisted(() => ({
  receivedInitialMetrics: [] as Array<Metrics | null | undefined>,
  installRouteLeavePopStateGuard: vi.fn(),
}));

vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({
    children,
    initialMetrics,
  }: {
    children?: ReactNode;
    initialMetrics?: Metrics | null;
  }) => {
    receivedInitialMetrics.push(initialMetrics);
    // Match real SafeAreaProvider: children do not mount on render 1 unless initialMetrics is set.
    return initialMetrics ? React.createElement(React.Fragment, null, children) : null;
  },
  initialWindowMetrics: {
    insets: { top: 47, right: 0, bottom: 34, left: 0 },
    frame: { x: 0, y: 0, width: 393, height: 852 },
  },
}));

vi.mock("expo-router", () => ({
  ExpoRoot: () => React.createElement("div", { "data-testid": "expo-root-mounted" }),
}));

vi.mock("expo-router/head", () => ({
  default: {
    Provider: ({ children }: { children?: ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  },
}));

vi.mock("expo-router/_ctx", () => ({ ctx: {} }));

vi.mock("@/i18n/provider", () => ({
  I18nProvider: ({ children }: { children?: ReactNode }) =>
    React.createElement(React.Fragment, null, children),
}));

vi.mock("@/keyboard", () => ({
  KeyboardRoot: ({ children }: { children?: ReactNode }) =>
    React.createElement(React.Fragment, null, children),
}));

vi.mock("@/navigation/route-leave-guard", () => ({
  installRouteLeavePopStateGuard,
}));

vi.mock("@/components/root-error-boundary", () => ({
  RootErrorBoundary: ({ children }: { children?: ReactNode }) =>
    React.createElement(React.Fragment, null, children),
}));

import { RootRouter } from "./root-app";

let root: Root | null = null;

beforeEach(() => {
  receivedInitialMetrics.length = 0;
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
  vi.stubGlobal("Node", dom.window.Node);
  vi.stubGlobal("navigator", dom.window.navigator);

  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
});

const EMPTY_ROUTES = {} as never;

describe("RootRouter", () => {
  it("passes synchronous initialMetrics to SafeAreaProvider so ExpoRoot mounts on render 1", () => {
    act(() => {
      root?.render(<RootRouter context={EMPTY_ROUTES} />);
    });

    expect(receivedInitialMetrics).toHaveLength(1);
    expect(receivedInitialMetrics[0]).toBeDefined();
    expect(document.querySelector('[data-testid="expo-root-mounted"]')).not.toBeNull();
  });
});
