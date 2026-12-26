import React, { useEffect, useImperativeHandle, useState, type ReactNode, type Ref } from "react";
import { act, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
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

let setChatActive: (active: boolean) => void = () => {};

function RetainedChat({ children }: { children: ReactNode }) {
  const [active, setActive] = useState(true);
  setChatActive = setActive;
  return <RetainedPanelActivity active={active}>{children}</RetainedPanelActivity>;
}

async function renderDiagramWithHardwareKeyboard() {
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
    claimPolicy: "typing-keys",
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
        <RetainedChat>
          <MermaidFenceHost
            code={"graph TD\nA --> B"}
            phase="complete"
            inheritedStyles={emptyTextStyle}
            textStyle={emptyTextStyle}
          />
        </RetainedChat>
      </ToastProvider>
    </CoreRegistriesProvider>,
  );
  return {
    view,
    core,
    pressEscape,
    overlayKeys: () => overlayKeys,
    dispose() {
      view.unmount();
      detach();
      pipeline.dispose();
      vi.unstubAllGlobals();
    },
  };
}

it("routes Android hardware Escape to the native diagram viewer before the agent", async () => {
  const { view, core, pressEscape, overlayKeys, dispose } =
    await renderDiagramWithHardwareKeyboard();
  try {
    act(() => view.getByLabelText("Diagram").click());
    expect(view.queryByLabelText("Close")).not.toBeNull();
    expect(overlayKeys()).toEqual(["Escape"]);

    act(pressEscape);
    expect(core.ranIds()).toEqual([]);
    await waitFor(() => expect(view.queryByLabelText("Close")).toBeNull());
    expect(overlayKeys()).toEqual([]);

    act(pressEscape);
    expect(core.ranIds()).toEqual(["paseo/agent.interrupt"]);
  } finally {
    dispose();
  }
});

it("closes the native diagram viewer for good when its chat leaves the screen", async () => {
  const { view, core, pressEscape, overlayKeys, dispose } =
    await renderDiagramWithHardwareKeyboard();
  try {
    act(() => view.getByLabelText("Diagram").click());
    expect(overlayKeys()).toEqual(["Escape"]);

    act(() => setChatActive(false));
    await waitFor(() => expect(view.queryByLabelText("Close")).toBeNull());
    expect(overlayKeys()).toEqual([]);

    act(pressEscape);
    expect(core.ranIds()).toEqual(["paseo/agent.interrupt"]);

    act(() => setChatActive(true));
    expect(view.queryByLabelText("Close")).toBeNull();
  } finally {
    dispose();
  }
});
