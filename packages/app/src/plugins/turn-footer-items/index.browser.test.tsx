import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, Pressable } from "react-native";
import { QueryClient } from "@tanstack/react-query";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import type { PluginTurnFooterItemProps } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompletedTurnFooterRow } from "@/agent-stream/turn-footer";
import { ToastProvider } from "@/contexts/toast-context";
import { createNativeStreamStrategy } from "@/agent-stream/strategy-native";
import type { StreamItem } from "@/types/stream";
import { pluginRegistry } from "../registry";
import type { InstalledPlugin } from "../types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOW = new Date(2026, 10, 8, 5, 0);
const REPLY_TIME = new Date(2026, 10, 8, 4, 59);
const REPLY: StreamItem = {
  kind: "assistant_message",
  id: "reply-1",
  text: "Pinned answer text.",
  timestamp: REPLY_TIME,
};
const TIMING = { completedAt: REPLY_TIME, durationMs: 12_000 };
const STRATEGY = createNativeStreamStrategy();

function makePlugin(
  serverId: string,
  id: string,
  items: InstalledPlugin["turnFooterItems"],
): InstalledPlugin {
  return {
    id,
    serverId,
    clientBundle: "",
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => undefined }),
    paseo: {
      workspaces: { ref: () => ({}) },
      agents: { ref: () => ({}) },
      projects: { ref: () => ({}) },
      terminals: { ref: () => ({}) },
    } as unknown as InstalledPlugin["paseo"],
    invoke: async () => undefined,
    subscribe: (() => ({ close() {} })) as unknown as InstalledPlugin["subscribe"],
    queryClient: new QueryClient(),
    cleanup: () => undefined,
    surfaces: [],
    settingsScreens: [],
    sidebarViews: [],
    sidebarItems: { header: [], footer: [] },
    legacySidebarItems: [],
    workspaceRowBadgeItems: [],
    filePanels: [],
    composerItems: [],
    turnFooterItems: items,
    newWorkspaceItems: [],
    workspacePanels: [],
    commandCenterItems: [],
    clientSlashCommands: [],
    attachmentSources: [],
    themes: [],
    timelineTransformers: [],
    timelineRenderers: [],
    notificationOpenHandlers: [],
  };
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  host = document.createElement("div");
  host.style.width = "880px";
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("PluginTurnFooterItems", () => {
  it("renders inline beside Copy/duration, passes getContent, isolates hosts, and contains errors", () => {
    let capturedContent = "";
    let capturedAgentId = "";
    function PinButton({ agentId, getContent }: PluginTurnFooterItemProps) {
      return (
        <Pressable
          testID="plugin-pin-btn"
          onPress={() => {
            capturedAgentId = agentId;
            capturedContent = getContent?.() ?? "";
          }}
        >
          <Text>Pin reply</Text>
        </Pressable>
      );
    }
    function OtherHostButton() {
      return <Text>Other host action</Text>;
    }
    function ThrowingButton(): React.ReactElement {
      throw new Error("boom");
    }

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(pluginRegistry, "getSnapshot").mockReturnValue([
      makePlugin("srv-a", "pins", [
        { id: "pin", Component: PinButton },
        { id: "broken", Component: ThrowingButton },
      ]),
      makePlugin("srv-b", "foreign", [{ id: "other", Component: OtherHostButton }]),
    ]);

    act(() => {
      root.render(
        <ToastProvider>
          <CompletedTurnFooterRow
            serverId="srv-a"
            agentId="agent-42"
            strategy={STRATEGY}
            items={[REPLY]}
            timing={TIMING}
            startIndex={0}
            supportsTimelineCursor={false}
          />
        </ToastProvider>,
      );
    });

    expect(host.textContent).toContain("Pin reply");
    expect(host.textContent).not.toContain("Other host action");
    // Host timing metadata stays intact even though a sibling plugin item threw.
    expect(host.querySelector('[data-testid="turn-footer-timing-label"]')).not.toBeNull();

    const button = host.querySelector('[data-testid="plugin-pin-btn"]') as HTMLElement | null;
    expect(button).not.toBeNull();
    act(() => {
      button?.click();
    });
    expect(capturedAgentId).toBe("agent-42");
    expect(capturedContent).toBe("Pinned answer text.");
    consoleError.mockRestore();
  });
});
