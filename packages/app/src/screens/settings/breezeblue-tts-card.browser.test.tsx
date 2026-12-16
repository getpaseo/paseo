import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { i18n } from "@/i18n/i18next";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { BreezeblueTtsCard } from "./breezeblue-tts-card";

const SERVER_ID = "host-1";

const state = vi.hoisted(() => ({
  config: null as MutableDaemonConfig | null,
  patches: [] as MutableDaemonConfigPatch[],
}));

const confirmMock = vi.hoisted(() => vi.fn(async () => true));

vi.mock("@/hooks/use-daemon-config", () => ({
  useDaemonConfig: () => ({
    config: state.config,
    isLoading: false,
    patchConfig: async (patch: MutableDaemonConfigPatch) => {
      state.patches.push(patch);
      const next: MutableDaemonConfig = {
        ...(state.config as MutableDaemonConfig),
        breezeblue: {
          hasApiKey:
            patch.breezeblue?.apiKey === null
              ? false
              : Boolean(patch.breezeblue?.apiKey) || state.config?.breezeblue?.hasApiKey === true,
          baseUrl: "https://api.breeze.blue",
        },
      };
      state.config = next;
      return next;
    },
  }),
}));

vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: confirmMock }));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  state.config = null;
  state.patches = [];
  confirmMock.mockClear();
});

function createConfig(overrides: Partial<MutableDaemonConfig>): MutableDaemonConfig {
  return {
    mcp: { injectIntoAgents: false },
    browserTools: { enabled: false },
    providers: {},
    metadataGeneration: { providers: [] },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    appendSystemPrompt: "",
    ...overrides,
  };
}

function mount(config: MutableDaemonConfig) {
  state.config = config;
  const queryClient = new QueryClient();
  queryClient.setQueryData(daemonConfigQueryKey(SERVER_ID), config);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <BreezeblueTtsCard serverId={SERVER_ID} />
        </I18nextProvider>
      </QueryClientProvider>,
    );
  });
}

function byTestId(testID: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testID}"]`);
}

function typeInto(testID: string, value: string) {
  const input = byTestId(testID)?.querySelector("input");
  if (!(input instanceof HTMLInputElement)) throw new Error(`Expected input in ${testID}`);
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function saveButton(): HTMLElement {
  const button = byTestId("breezeblue-tts-save");
  if (!(button instanceof HTMLElement)) throw new Error("Expected Save button");
  return button;
}

describe("BreezeblueTtsCard", () => {
  it("shows Not configured without a key and saves everything typed into the form", async () => {
    mount(createConfig({ breezeblue: { hasApiKey: false } }));

    expect(byTestId("breezeblue-tts-status")?.textContent).toContain("Status");
    expect(byTestId("breezeblue-tts-status-badge")?.textContent).toContain("Not configured");
    expect(byTestId("breezeblue-tts-clear-key")).toBeNull();
    const apiKeyInput = byTestId("breezeblue-tts-api-key")?.querySelector("input");
    expect(apiKeyInput?.getAttribute("type")).toBe("password");
    expect(saveButton().getAttribute("aria-disabled")).toBe("true");

    typeInto("breezeblue-tts-api-key", "bb-secret");
    typeInto("breezeblue-tts-default-voice", "voice-1");
    typeInto("breezeblue-tts-default-model", "breeze-tts-2");
    typeInto("breezeblue-tts-base-url", "https://proxy.example");

    await act(async () => {
      saveButton().click();
    });

    expect(state.patches).toEqual([
      {
        breezeblue: {
          apiKey: "bb-secret",
          defaultVoiceId: "voice-1",
          defaultModelId: "breeze-tts-2",
          baseUrl: "https://proxy.example",
        },
      },
    ]);
  });

  it("keeps the saved key when only other fields change and clears each field sent as null", async () => {
    mount(
      createConfig({
        breezeblue: {
          hasApiKey: true,
          defaultVoiceId: "voice-1",
          baseUrl: "https://api.breeze.blue",
        },
      }),
    );

    expect(byTestId("breezeblue-tts-status-badge")?.textContent).toContain("Configured");
    typeInto("breezeblue-tts-default-voice", "");
    await act(async () => {
      saveButton().click();
    });

    expect(state.patches).toEqual([
      { breezeblue: { defaultVoiceId: null, defaultModelId: null, baseUrl: null } },
    ]);
  });

  it("confirms before clearing the key", async () => {
    mount(createConfig({ breezeblue: { hasApiKey: true } }));

    await act(async () => {
      byTestId("breezeblue-tts-clear-key")?.click();
    });

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(state.patches).toEqual([{ breezeblue: { apiKey: null } }]);
    expect(byTestId("breezeblue-tts-status-badge")?.textContent).toContain("Not configured");
  });
});
