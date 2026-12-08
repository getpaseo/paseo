import React, { useEffect, useImperativeHandle, type Ref } from "react";
import { act, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreRegistriesProvider, createRecordingCoreRegistries } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { useOverlayKeys } from "@/keyboard/internal/overlay-registration";
import { overlays } from "@/keyboard/internal/overlays";
import { createKeyboardPipeline } from "@/keyboard/internal/pipeline";
import type { HardwareKeyboardEvent } from "@/keyboard/internal/sources/hardware";
import { createHardwareKeyboardSource } from "@/keyboard/internal/sources/native";
import { MermaidFenceHost } from "./host.native";

vi.mock("@/keyboard/internal/overlay-registration", () =>
  vi.importActual("@/keyboard/internal/overlay-registration.ts"),
);

vi.mock("react-native-webview", () => ({
  WebView: function TestWebView({ ref, onMessage }: TestWebViewProps) {
    useImperativeHandle(ref, () => ({
      injectJavaScript(script) {
        const start = script.indexOf("{");
        const end = script.lastIndexOf("}") + 1;
        const request = JSON.parse(script.slice(start, end));
        send({ ...request, type: "rendered", width: 128, height: 64 });
      },
    }));

    function send(message: object) {
      onMessage({ nativeEvent: { data: JSON.stringify(message) } });
    }

    useEffect(() => {
      onMessage({ nativeEvent: { data: '{"type":"bridgeReady"}' } });
    }, [onMessage]);
    return null;
  },
}));

interface TestWebViewProps {
  ref: Ref<{ injectJavaScript: (script: string) => void }>;
  onMessage: (event: { nativeEvent: { data: string } }) => void;
}

const emptyTextStyle = {};

it("routes Android hardware Escape to the native diagram viewer before the agent", async () => {
  const nativeRegistration = await vi.importActual<
    typeof import("@/keyboard/internal/overlay-registration")
  >("@/keyboard/internal/overlay-registration.ts");
  expect(useOverlayKeys).toBe(nativeRegistration.useOverlayKeys);
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  const core = createRecordingCoreRegistries();
  const pipeline = createKeyboardPipeline({
    getContext: () => ({ isMac: false, usesDesktopBindings: false, commandCenterOpen: false }),
    keybindings: core.keybindings,
    isCapturing: () => false,
    overlays,
  });
  const hardware = new Set<(event: HardwareKeyboardEvent) => void>();
  let overlayKeys: readonly string[] = [];
  const source = createHardwareKeyboardSource({
    subscribe(handler) {
      hardware.add(handler);
      return () => hardware.delete(handler);
    },
    setOverlayKeys(keys) {
      overlayKeys = keys;
    },
    setClaimedShortcuts() {},
  });
  const detach = source.attach({
    keyDown: pipeline.keyDown,
    keyUp() {},
    blur() {},
    commandCenterOpen: () => false,
    subscribeCommandCenter: () => () => {},
    activeScopes: () => core.scopes.getActiveScopes(),
    subscribeScopes: (listener) => core.scopes.subscribe(listener),
  });
  const pressEscape = () => {
    const claimed = overlayKeys.includes("Escape");
    const key = {
      key: "Escape",
      code: "Escape",
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      repeat: false,
      isComposing: false,
    };
    for (const emit of hardware) emit({ ...key, phase: "down" });
    for (const emit of hardware) emit({ ...key, phase: "up" });
    if (!claimed) document.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape" }));
  };
  const view = render(
    <CoreRegistriesProvider registries={core}>
      <ToastProvider>
        <MermaidFenceHost
          code={"graph TD\nA --> B"}
          phase="complete"
          inheritedStyles={emptyTextStyle}
          textStyle={emptyTextStyle}
        />
      </ToastProvider>
    </CoreRegistriesProvider>,
  );
  try {
    act(() => view.getByLabelText("Diagram").click());
    expect(view.queryByLabelText("Close")).not.toBeNull();
    const keysWhileOpen = overlayKeys;

    act(pressEscape);
    expect(core.ranIds()).toEqual([]);
    expect(keysWhileOpen).toEqual(["Escape"]);
    await waitFor(() => expect(view.queryByLabelText("Close")).toBeNull());
    expect(overlayKeys).toEqual([]);

    act(pressEscape);
    expect(core.ranIds()).toEqual(["paseo/agent.interrupt"]);
  } finally {
    view.unmount();
    detach();
    pipeline.dispose();
    vi.unstubAllGlobals();
  }
});
