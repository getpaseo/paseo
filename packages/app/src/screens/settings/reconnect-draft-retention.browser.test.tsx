import React, { act, useCallback, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { NavigationContainer } from "expo-router/react-navigation";
import { I18nextProvider } from "react-i18next";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  AgentProfile,
  AgentSkillsStatus,
  MutableDaemonConfig,
  MutableDaemonConfigPatch,
  ServerInfoStatusPayload,
  TailscaleStatus,
} from "@getpaseo/protocol/messages";
import type { LocalSpeechModel } from "@getpaseo/protocol/speech/rpc-schemas";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { AgentProfilesListAndItem } from "@/agent-profiles/settings/agent-profiles-section";
import { SettingsCard } from "@/components/settings";
import { ToastProvider } from "@/contexts/toast-context";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { queryClient } from "@/data/query-client";
import { PairDeviceSection } from "@/devices/pair-device-section";
import { TailscaleRow } from "@/devices/tailscale-row";
import { DragProvider } from "@/dnd";
import { i18n } from "@/i18n/i18next";
import { createRealStack } from "@/navigation/route-location/testing";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { CompactViewportContext } from "@/shell-layout/viewport-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore } from "@/stores/session-store";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "@/test/connected-host";
import { HostDaemonPage, HostTerminalsPage, HostToolsPage, HostWorkspacesPage } from "./host-page";
import { HostVoicePage } from "./voice/voice-page";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const noop = () => {};
const Stack = createRealStack();

function RouteShell({ children }: { children: ReactNode }) {
  const renderScreen = useCallback(() => <DragProvider>{children}</DragProvider>, [children]);
  return (
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <CompactViewportContext.Provider value={false}>
          <PortalProvider>
            <NavigationContainer>
              <Stack.Navigator>
                <Stack.Screen name="settings">{renderScreen}</Stack.Screen>
              </Stack.Navigator>
            </NavigationContainer>
          </PortalProvider>
        </CompactViewportContext.Provider>
      </ViewportProvider>
    </SafeAreaInsetsContext.Provider>
  );
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let activeStore: HostRuntimeStore | null = null;
let activeServerId: string | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  activeStore?.dispose();
  if (activeServerId) {
    useSessionStore.getState().clearSession(activeServerId);
  }
  queryClient.clear();
  root = null;
  container = null;
  activeStore = null;
  activeServerId = null;
});

function byTestId(testID: string): HTMLElement {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  if (!(found instanceof HTMLElement)) {
    throw new Error(`Missing testID: ${testID}`);
  }
  return found;
}

function queryTestId(testID: string): HTMLElement | null {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  return found instanceof HTMLElement ? found : null;
}

function pressDetailRow(testID: string): void {
  const row = byTestId(testID);
  const trigger = row.querySelector('[role="button"]');
  if (trigger instanceof HTMLElement) {
    trigger.click();
    return;
  }
  row.click();
}

function resolveInput(element: HTMLElement): HTMLInputElement | HTMLTextAreaElement {
  const input =
    element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
      ? element
      : element.querySelector("input, textarea");
  if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) {
    throw new Error("Missing input element");
  }
  return input;
}

function setInputValue(element: HTMLElement, value: string) {
  const input = resolveInput(element);
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function inputValue(element: HTMLElement): string {
  return resolveInput(element).value;
}

function isDisabled(element: HTMLElement): boolean {
  return (
    element.getAttribute("aria-disabled") === "true" ||
    (element instanceof HTMLButtonElement && element.disabled)
  );
}

function makeDaemonConfig(overrides: Partial<MutableDaemonConfig> = {}): MutableDaemonConfig {
  return {
    mcp: { injectIntoAgents: true },
    browserTools: { enabled: true },
    providers: {},
    metadataGeneration: { providers: [] },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    appendSystemPrompt: "",
    ...overrides,
  };
}

function makeDaemonStatus(
  serverId: string,
  tailscale: TailscaleStatus,
): Awaited<ReturnType<DaemonClient["getDaemonStatus"]>> {
  return {
    requestId: "status-1",
    serverId,
    pid: 1,
    nodePath: "/usr/bin/node",
    listen: "127.0.0.1:6767",
    providers: [],
    tailscale,
  };
}

async function mountWithHost(input: {
  serverId: string;
  features?: ServerInfoStatusPayload["features"];
  answers?: Partial<DaemonClient>;
  initialConfig?: MutableDaemonConfig;
  element: ReactNode;
}) {
  await page.viewport(1280, 800);
  const connection = createHostConnection();
  const client = createConnectedHostClient({
    serverId: input.serverId,
    connection,
    features: input.features,
    answers: input.answers,
  });
  const store = await connectHostRuntime({ serverId: input.serverId, client });
  await store.upsertConnectionFromListen({
    serverId: input.serverId,
    hostname: "host",
    listenAddress: "127.0.0.1:1",
  });
  await expect.poll(() => store.getSnapshot(input.serverId)?.connectionStatus).toBe("online");
  activeStore = store;
  activeServerId = input.serverId;

  useSessionStore.getState().updateSessionServerInfo(input.serverId, {
    serverId: input.serverId,
    hostname: "host",
    version: "0.23.0",
    features: input.features,
  });
  if (input.initialConfig) {
    queryClient.setQueryData(daemonConfigQueryKey(input.serverId), input.initialConfig);
  }

  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <HostRuntimeStoreProvider store={store}>
        <ActionRegistryProvider actions={actions} scopes={scopes}>
          <QueryClientProvider client={queryClient}>
            <I18nextProvider i18n={i18n}>
              <ToastProvider>
                <RouteShell>{input.element}</RouteShell>
              </ToastProvider>
            </I18nextProvider>
          </QueryClientProvider>
        </ActionRegistryProvider>
      </HostRuntimeStoreProvider>,
    );
  });

  return { connection, store, client };
}

describe("Settings reconnect view gates and draft retention", () => {
  it("keeps HostToolsPage, AgentSkillsSection, and open AppendSystemPromptRow draft across disconnect with one top banner and preserved row descriptions", async () => {
    const serverId = "srv-tools-page";
    const initialConfig = makeDaemonConfig({
      appendSystemPrompt: "Initial prompt",
      mcp: { injectIntoAgents: true },
      browserTools: { enabled: true },
    });
    const patchDaemonConfig = vi.fn<DaemonClient["patchDaemonConfig"]>(
      async (patch: MutableDaemonConfigPatch) => ({
        requestId: "patch-1",
        config: {
          ...initialConfig,
          appendSystemPrompt: patch.appendSystemPrompt ?? initialConfig.appendSystemPrompt,
        },
      }),
    );
    const skillsStatus: AgentSkillsStatus = {
      state: "up-to-date",
      ops: [],
      available: ["paseo"],
      installed: ["paseo"],
      selection: { mode: "all" },
    };

    const { connection } = await mountWithHost({
      serverId,
      features: { daemonToolsConfig: true, skillManagement: true },
      initialConfig,
      answers: {
        getDaemonConfig: async () => ({ requestId: "cfg-1", config: initialConfig }),
        patchDaemonConfig,
        getAgentSkillsStatus: async () => skillsStatus,
      },
      element: <HostToolsPage serverId={serverId} />,
    });

    await expect.poll(() => queryTestId("host-page-append-system-prompt-edit")).not.toBeNull();
    await expect.poll(() => queryTestId("host-agent-skills-card")).not.toBeNull();

    const toolsSwitch = () => byTestId("host-page-tools-master-switch");
    const editPromptButton = () => byTestId("host-page-append-system-prompt-edit");
    const skillsSwitch = () => {
      const card = byTestId("host-agent-skills-card");
      const sw = card.querySelector('[role="switch"]');
      if (!(sw instanceof HTMLElement)) throw new Error("Missing skills switch");
      return sw;
    };

    expect(isDisabled(toolsSwitch())).toBe(false);
    expect(isDisabled(editPromptButton())).toBe(false);
    await expect.poll(() => isDisabled(skillsSwitch())).toBe(false);

    await act(async () => {
      editPromptButton().click();
    });
    await expect.poll(() => queryTestId("host-page-append-system-prompt-input")).not.toBeNull();
    await act(async () => {
      setInputValue(byTestId("host-page-append-system-prompt-input"), "Unsaved prompt draft");
    });

    await act(async () => {
      connection.disconnect();
    });

    // Single top connection alert (no stacked fallback), cards stay mounted, controls disabled,
    // and row descriptions stay preserved.
    await expect.poll(() => queryTestId("host-connection-error")).not.toBeNull();
    expect(queryTestId("host-offline-banner")).toBeNull();
    expect(isDisabled(toolsSwitch())).toBe(true);
    expect(isDisabled(editPromptButton())).toBe(true);
    expect(isDisabled(skillsSwitch())).toBe(true);
    expect(byTestId("host-page-append-system-prompt-card").textContent).toContain(
      i18n.t("settings.host.orchestration.systemPrompt.hint"),
    );
    expect(byTestId("host-page-tools-row").textContent).toContain(
      i18n.t("settings.host.orchestration.enableTools.hint"),
    );
    expect(byTestId("host-agent-skills-card").textContent).toContain(
      i18n.t("settings.host.skills.description"),
    );

    // Open sheet stays mounted with warning alert, disabled Save, and editable input.
    const offlineAlert = byTestId("host-page-append-system-prompt-offline");
    expect(offlineAlert.getAttribute("role")).toBe("alert");
    expect(isDisabled(byTestId("host-page-append-system-prompt-save"))).toBe(true);
    expect(inputValue(byTestId("host-page-append-system-prompt-input"))).toBe(
      "Unsaved prompt draft",
    );
    await act(async () => {
      setInputValue(
        byTestId("host-page-append-system-prompt-input"),
        "Unsaved prompt draft + offline",
      );
    });
    expect(inputValue(byTestId("host-page-append-system-prompt-input"))).toBe(
      "Unsaved prompt draft + offline",
    );

    // Reconnect: banner clears, switches re-enable, and draft saves.
    await act(async () => {
      connection.reconnect();
    });
    await expect.poll(() => queryTestId("host-connection-error")).toBeNull();
    expect(queryTestId("host-offline-banner")).toBeNull();
    await expect.poll(() => isDisabled(toolsSwitch())).toBe(false);
    await expect.poll(() => isDisabled(skillsSwitch())).toBe(false);
    await expect
      .poll(() => isDisabled(byTestId("host-page-append-system-prompt-save")))
      .toBe(false);

    await act(async () => {
      byTestId("host-page-append-system-prompt-save").click();
    });
    await expect.poll(() => patchDaemonConfig.mock.calls.length).toBe(1);
    expect(patchDaemonConfig).toHaveBeenCalledWith({
      appendSystemPrompt: "Unsaved prompt draft + offline",
    });
  });

  it("keeps HostWorkspacesPage and open MetadataInstructionsSheet draft mounted across disconnect", async () => {
    const serverId = "srv-workspaces-page";
    const initialConfig = makeDaemonConfig({
      autoArchiveAfterMerge: true,
      metadataGeneration: { providers: [], instructions: "Initial instructions" },
    });
    const patchDaemonConfig = vi.fn<DaemonClient["patchDaemonConfig"]>(
      async (patch: MutableDaemonConfigPatch) => ({
        requestId: "patch-1",
        config: {
          ...initialConfig,
          metadataGeneration: {
            ...initialConfig.metadataGeneration,
            ...patch.metadataGeneration,
          },
        },
      }),
    );

    const { connection } = await mountWithHost({
      serverId,
      features: { metadataGenerationInstructions: true },
      initialConfig,
      answers: {
        getDaemonConfig: async () => ({ requestId: "cfg-1", config: initialConfig }),
        patchDaemonConfig,
      },
      element: <HostWorkspacesPage serverId={serverId} />,
    });

    await expect
      .poll(() => queryTestId("host-page-auto-archive-merged-workspaces-switch"))
      .not.toBeNull();
    const autoArchiveSwitch = () => byTestId("host-page-auto-archive-merged-workspaces-switch");
    expect(isDisabled(autoArchiveSwitch())).toBe(false);

    await act(async () => {
      pressDetailRow("metadata-generation-instructions-row");
    });
    await expect.poll(() => queryTestId("metadata-generation-instructions-input")).not.toBeNull();
    await act(async () => {
      setInputValue(byTestId("metadata-generation-instructions-input"), "Draft metadata prompt");
    });

    await act(async () => {
      connection.disconnect();
    });

    await expect.poll(() => queryTestId("host-connection-error")).not.toBeNull();
    expect(queryTestId("host-offline-banner")).toBeNull();
    expect(isDisabled(autoArchiveSwitch())).toBe(true);
    expect(byTestId("host-page-auto-archive-merged-workspaces-card").textContent).toContain(
      i18n.t("settings.host.workspaces.archiveAfterMerge.description"),
    );
    expect(byTestId("metadata-generation-instructions-offline").getAttribute("role")).toBe("alert");
    expect(isDisabled(byTestId("metadata-generation-instructions-save"))).toBe(true);
    expect(inputValue(byTestId("metadata-generation-instructions-input"))).toBe(
      "Draft metadata prompt",
    );

    await act(async () => {
      connection.reconnect();
    });
    await expect.poll(() => isDisabled(autoArchiveSwitch())).toBe(false);
    await expect
      .poll(() => isDisabled(byTestId("metadata-generation-instructions-save")))
      .toBe(false);
    await act(async () => {
      byTestId("metadata-generation-instructions-save").click();
    });
    await expect.poll(() => patchDaemonConfig.mock.calls.length).toBe(1);
    expect(patchDaemonConfig).toHaveBeenCalledWith({
      metadataGeneration: { instructions: "Draft metadata prompt" },
    });
  });

  it("keeps HostDaemonPage runtime rows and open ResumePromptSheet draft mounted across disconnect", async () => {
    const serverId = "srv-daemon-page";
    const initialConfig = makeDaemonConfig({
      resumeOnStartup: true,
      resumePrompt: "Resume working.",
      idleRuntimeCleanup: true,
    });
    const patchDaemonConfig = vi.fn<DaemonClient["patchDaemonConfig"]>(
      async (patch: MutableDaemonConfigPatch) => ({
        requestId: "patch-1",
        config: {
          ...initialConfig,
          resumePrompt: patch.resumePrompt ?? initialConfig.resumePrompt,
        },
      }),
    );

    const { connection } = await mountWithHost({
      serverId,
      features: { resumeOnStartupSetting: true, idleRuntimeCleanupSetting: true },
      initialConfig,
      answers: {
        getDaemonConfig: async () => ({ requestId: "cfg-1", config: initialConfig }),
        patchDaemonConfig,
      },
      element: <HostDaemonPage serverId={serverId} />,
    });

    await expect.poll(() => queryTestId("host-page-restart-recovery-switch")).not.toBeNull();
    const resumeSwitch = () => byTestId("host-page-restart-recovery-switch");
    const idleSwitch = () => byTestId("host-page-idle-runtime-cleanup-switch");
    expect(isDisabled(resumeSwitch())).toBe(false);
    expect(isDisabled(idleSwitch())).toBe(false);

    await act(async () => {
      byTestId("host-page-restart-recovery-edit").click();
    });
    await expect.poll(() => queryTestId("host-page-restart-recovery-prompt-input")).not.toBeNull();
    await act(async () => {
      setInputValue(
        byTestId("host-page-restart-recovery-prompt-input"),
        "Continue where you left off.",
      );
    });

    await act(async () => {
      connection.disconnect();
    });

    await expect.poll(() => queryTestId("host-connection-error")).not.toBeNull();
    expect(queryTestId("host-offline-banner")).toBeNull();
    expect(isDisabled(resumeSwitch())).toBe(true);
    expect(isDisabled(idleSwitch())).toBe(true);
    expect(byTestId("host-page-restart-recovery-card").textContent).toContain(
      i18n.t("settings.host.agents.resumeOnStartup.hint"),
    );
    expect(byTestId("host-page-idle-runtime-cleanup-card").textContent).toContain(
      i18n.t("settings.host.agents.idleRuntimeCleanup.hint"),
    );
    expect(byTestId("host-page-restart-recovery-offline").getAttribute("role")).toBe("alert");
    expect(isDisabled(byTestId("host-page-restart-recovery-save"))).toBe(true);
    expect(inputValue(byTestId("host-page-restart-recovery-prompt-input"))).toBe(
      "Continue where you left off.",
    );

    await act(async () => {
      connection.reconnect();
    });
    await expect.poll(() => isDisabled(resumeSwitch())).toBe(false);
    await expect.poll(() => isDisabled(idleSwitch())).toBe(false);
    await expect.poll(() => isDisabled(byTestId("host-page-restart-recovery-save"))).toBe(false);
    await act(async () => {
      byTestId("host-page-restart-recovery-save").click();
    });
    await expect.poll(() => patchDaemonConfig.mock.calls.length).toBe(1);
    expect(patchDaemonConfig).toHaveBeenCalledWith({
      resumePrompt: "Continue where you left off.",
    });
  });

  it("keeps HostTerminalsPage and open TerminalProfileEditModal draft mounted across disconnect", async () => {
    const serverId = "srv-terminals-page";
    const initialConfig = makeDaemonConfig({
      enableTerminalAgentHooks: true,
      terminalProfiles: [{ id: "prof-1", name: "Claude", command: "claude", args: ["--resume"] }],
    });
    const patchDaemonConfig = vi.fn<DaemonClient["patchDaemonConfig"]>(
      async (patch: MutableDaemonConfigPatch) => ({
        requestId: "patch-1",
        config: {
          ...initialConfig,
          terminalProfiles: patch.terminalProfiles ?? initialConfig.terminalProfiles,
        },
      }),
    );

    const { connection } = await mountWithHost({
      serverId,
      initialConfig,
      answers: {
        getDaemonConfig: async () => ({ requestId: "cfg-1", config: initialConfig }),
        patchDaemonConfig,
      },
      element: <HostTerminalsPage serverId={serverId} />,
    });

    await expect.poll(() => queryTestId("host-page-terminal-agent-hooks-switch")).not.toBeNull();
    const hooksSwitch = () => byTestId("host-page-terminal-agent-hooks-switch");
    expect(isDisabled(hooksSwitch())).toBe(false);

    await act(async () => {
      byTestId("terminal-profile-edit-prof-1").click();
    });
    await expect.poll(() => queryTestId("terminal-profile-name-input")).not.toBeNull();
    await act(async () => {
      setInputValue(byTestId("terminal-profile-name-input"), "Claude Draft");
    });

    await act(async () => {
      connection.disconnect();
    });

    await expect.poll(() => queryTestId("host-connection-error")).not.toBeNull();
    expect(queryTestId("host-offline-banner")).toBeNull();
    expect(isDisabled(hooksSwitch())).toBe(true);
    expect(isDisabled(byTestId("terminal-profile-edit-prof-1"))).toBe(true);
    expect(byTestId("host-page-terminal-agent-hooks-card").textContent).toContain(
      i18n.t("settings.host.terminalAgents.hooks.description"),
    );
    expect(byTestId("terminal-profile-offline-alert").getAttribute("role")).toBe("alert");
    expect(isDisabled(byTestId("terminal-profile-save-button"))).toBe(true);
    expect(inputValue(byTestId("terminal-profile-name-input"))).toBe("Claude Draft");

    await act(async () => {
      connection.reconnect();
    });
    await expect.poll(() => isDisabled(hooksSwitch())).toBe(false);
    await expect.poll(() => isDisabled(byTestId("terminal-profile-save-button"))).toBe(false);
    await act(async () => {
      byTestId("terminal-profile-save-button").click();
    });
    await expect.poll(() => patchDaemonConfig.mock.calls.length).toBe(1);
    expect(patchDaemonConfig).toHaveBeenCalledWith({
      terminalProfiles: [
        { id: "prof-1", name: "Claude Draft", command: "claude", args: ["--resume"] },
      ],
    });
  });

  it("keeps HostVoicePage cached speech settings and local models visible across disconnect with one top banner", async () => {
    const serverId = "srv-voice-page";
    const initialConfig = makeDaemonConfig({
      features: {
        dictation: { enabled: true, stt: { provider: "local", model: "whisper-base" } },
        voiceMode: {
          enabled: false,
          stt: { provider: "local", model: "whisper-base" },
          tts: { provider: "local", model: "kokoro" },
        },
      },
    });
    const patchDaemonConfig = vi.fn<DaemonClient["patchDaemonConfig"]>(async () => ({
      requestId: "patch-1",
      config: initialConfig,
    }));
    const localModels: LocalSpeechModel[] = [
      {
        id: "whisper-base",
        kind: "stt",
        label: "Whisper Base",
        description: "Fast English model",
        languages: ["en"],
        downloadSizeBytes: 140_000_000,
        isDefault: true,
        inUse: true,
        status: "installed",
      },
      {
        id: "whisper-small",
        kind: "stt",
        label: "Whisper Small",
        description: "More accurate",
        languages: ["en"],
        downloadSizeBytes: 460_000_000,
        isDefault: false,
        inUse: false,
        status: "not_installed",
      },
    ];

    const { connection } = await mountWithHost({
      serverId,
      features: { speechSettings: true },
      initialConfig,
      answers: {
        getDaemonConfig: async () => ({ requestId: "cfg-1", config: initialConfig }),
        patchDaemonConfig,
        listLocalSpeechModels: async () => localModels,
      },
      element: <HostVoicePage serverId={serverId} />,
    });

    await expect.poll(() => queryTestId("voice-site-dictation.stt")).not.toBeNull();
    const dictationSwitch = () => {
      const sw = document.querySelector(
        `[role="switch"][aria-label="${i18n.t("settings.voice.dictation.enabled")}"]`,
      );
      if (!(sw instanceof HTMLElement)) throw new Error("Missing dictation switch");
      return sw;
    };
    const voiceModeSwitch = () => {
      const sw = document.querySelector(
        `[role="switch"][aria-label="${i18n.t("settings.voice.voiceMode.enabled")}"]`,
      );
      if (!(sw instanceof HTMLElement)) throw new Error("Missing voice mode switch");
      return sw;
    };
    await expect
      .poll(() => byTestId("voice-site-dictation.stt").textContent)
      .toContain("Whisper Base");
    expect(isDisabled(dictationSwitch())).toBe(false);
    expect(isDisabled(voiceModeSwitch())).toBe(false);

    // Open SpeechProviderSheet and make a valid edit so Save starts enabled before disconnecting.
    await act(async () => {
      pressDetailRow("voice-site-dictation.stt");
    });
    await expect.poll(() => queryTestId("voice-local-models")).not.toBeNull();
    expect(isDisabled(byTestId("voice-model-download-whisper-small"))).toBe(false);
    await act(async () => {
      byTestId("voice-model-whisper-small").click();
    });
    await expect.poll(() => isDisabled(byTestId("voice-provider-save"))).toBe(false);

    await act(async () => {
      connection.disconnect();
    });

    // Single top banner, cached settings & models stay visible, host actions & provider rows disabled.
    await expect.poll(() => queryTestId("host-connection-error")).not.toBeNull();
    expect(queryTestId("voice-offline-alert")).toBeNull();
    expect(isDisabled(dictationSwitch())).toBe(true);
    expect(isDisabled(voiceModeSwitch())).toBe(true);
    const siteButton = byTestId("voice-site-dictation.stt").querySelector('[role="button"]');
    if (!(siteButton instanceof HTMLElement)) {
      throw new Error("Missing voice-site-dictation.stt button");
    }
    expect(isDisabled(siteButton)).toBe(true);
    expect(byTestId("voice-provider-offline-alert").getAttribute("role")).toBe("alert");
    expect(isDisabled(byTestId("voice-model-download-whisper-small"))).toBe(true);
    expect(isDisabled(byTestId("voice-provider-save"))).toBe(true);

    await act(async () => {
      connection.reconnect();
    });
    await expect.poll(() => queryTestId("host-connection-error")).toBeNull();
    expect(queryTestId("voice-offline-alert")).toBeNull();
    await expect.poll(() => isDisabled(dictationSwitch())).toBe(false);
    await expect.poll(() => isDisabled(voiceModeSwitch())).toBe(false);
    await expect.poll(() => isDisabled(byTestId("voice-model-download-whisper-small"))).toBe(false);
    await expect.poll(() => isDisabled(byTestId("voice-provider-save"))).toBe(false);

    await act(async () => {
      byTestId("voice-provider-save").click();
    });
    await expect.poll(() => patchDaemonConfig.mock.calls.length).toBe(1);
    expect(patchDaemonConfig).toHaveBeenCalledWith({
      features: {
        dictation: {
          stt: { provider: "local", model: "whisper-small" },
        },
      },
    });
  });

  it("keeps TailscaleControl mounted with cached status and disabled switch across disconnect", async () => {
    const serverId = "srv-tailscale-row";
    const tailscaleStatus: TailscaleStatus = {
      state: "on",
      ip: "100.64.0.10",
      address: "100.64.0.10:6767",
      disconnectsCurrentConnection: false,
    };

    const { connection } = await mountWithHost({
      serverId,
      features: { tailscale: true },
      answers: {
        getDaemonStatus: async () => makeDaemonStatus(serverId, tailscaleStatus),
      },
      element: (
        <SettingsCard>
          <TailscaleRow serverId={serverId} />
        </SettingsCard>
      ),
    });

    const findTailscaleSwitch = () => {
      const sw = document.querySelector('[role="switch"][aria-label="Tailscale"]');
      return sw instanceof HTMLElement ? sw : null;
    };

    await expect.poll(() => findTailscaleSwitch()).not.toBeNull();
    await expect.poll(() => queryTestId("devices-tailscale-address")).not.toBeNull();
    expect(findTailscaleSwitch()?.getAttribute("aria-checked")).toBe("true");
    expect(isDisabled(findTailscaleSwitch()!)).toBe(false);

    await act(async () => {
      connection.disconnect();
    });

    // Stays mounted with cached checked value + address, disabled offline (not unmounted to value=null).
    await expect.poll(() => isDisabled(findTailscaleSwitch()!)).toBe(true);
    expect(findTailscaleSwitch()?.getAttribute("aria-checked")).toBe("true");
    expect(byTestId("devices-tailscale-address").textContent).toContain("100.64.0.10:6767");
    expect(document.body.textContent).not.toContain(i18n.t("workspace.terminal.hostDisconnected"));

    await act(async () => {
      connection.reconnect();
    });
    await expect.poll(() => isDisabled(findTailscaleSwitch()!)).toBe(false);
    expect(findTailscaleSwitch()?.getAttribute("aria-checked")).toBe("true");
  });

  it("keeps AgentProfilesListAndItem roster visible across disconnect with offline banner and disabled actions", async () => {
    const serverId = "srv-agent-profiles";
    const profile: AgentProfile = {
      id: "profile-1",
      name: "Fast coder",
      provider: "claude",
      model: "claude-sonnet-4-5",
    };
    const initialConfig = makeDaemonConfig({
      agentProfiles: [profile],
    });

    const { connection } = await mountWithHost({
      serverId,
      features: { agentProfiles: true, agentConfigApply: true },
      initialConfig,
      answers: {
        getDaemonConfig: async () => ({ requestId: "cfg-1", config: initialConfig }),
        getProvidersSnapshot: async () => ({
          requestId: "prov-1",
          entries: [],
          snapshotHash: "hash-1",
          generatedAt: "2026-12-26T00:00:00.000Z",
        }),
      },
      element: (
        <AgentProfilesListAndItem
          serverId={serverId}
          listKey="agent-profiles"
          title="Agent profiles"
          selectedProfileId={null}
          item={null}
          onBack={noop}
          onOpenProfile={noop}
          onProfileRemoved={noop}
        />
      ),
    });

    await expect.poll(() => queryTestId("agent-profile-row-profile-1")).not.toBeNull();
    expect(byTestId("agent-profile-row-profile-1").textContent).toContain("Fast coder");
    expect(isDisabled(byTestId("agent-profiles-add-button"))).toBe(false);
    expect(isDisabled(byTestId("agent-profiles-add-row"))).toBe(false);

    await act(async () => {
      connection.disconnect();
    });

    await expect.poll(() => queryTestId("host-connection-error")).not.toBeNull();
    expect(queryTestId("agent-profiles-unavailable")).toBeNull();
    expect(queryTestId("agent-profile-row-profile-1")).not.toBeNull();
    expect(byTestId("agent-profile-row-profile-1").textContent).toContain("Fast coder");
    expect(isDisabled(byTestId("agent-profiles-add-button"))).toBe(true);
    expect(isDisabled(byTestId("agent-profiles-add-row"))).toBe(true);
    expect(queryTestId("agent-profile-drag-profile-1")).toBeNull();

    await act(async () => {
      connection.reconnect();
    });

    await expect.poll(() => queryTestId("host-connection-error")).toBeNull();
    await expect.poll(() => isDisabled(byTestId("agent-profiles-add-button"))).toBe(false);
    await expect.poll(() => isDisabled(byTestId("agent-profiles-add-row"))).toBe(false);
    await expect.poll(() => queryTestId("agent-profile-drag-profile-1")).not.toBeNull();
  });

  it("keeps loaded PairDeviceSection offer visible across disconnect with offline banner and disabled actions", async () => {
    const serverId = "srv-pair-device";
    const onOpenPassword = vi.fn();

    const { connection, store } = await mountWithHost({
      serverId,
      features: {
        daemonStatusRpc: true,
        relayConfig: true,
        daemonPasswordManagement: true,
      },
      answers: {
        getDaemonPairingOffer: async () => ({
          requestId: "offer-1",
          relayEnabled: true,
          url: "https://paseo.sh/pair#cached-offer",
        }),
      },
      element: (
        <PairDeviceSection serverId={serverId} onClose={noop} onOpenPassword={onOpenPassword} />
      ),
    });

    await expect.poll(() => queryTestId("pairing-set-password-button")).not.toBeNull();
    expect(resolveInput(byTestId("pair-device-content")).value).toBe(
      "https://paseo.sh/pair#cached-offer",
    );
    expect(isDisabled(byTestId("pairing-set-password-button"))).toBe(false);

    await act(async () => {
      connection.disconnect();
    });

    await expect.poll(() => queryTestId("pair-device-offline-alert")).not.toBeNull();
    expect(byTestId("pair-device-offline-alert").getAttribute("role")).toBe("alert");
    expect(resolveInput(byTestId("pair-device-content")).value).toBe(
      "https://paseo.sh/pair#cached-offer",
    );
    expect(isDisabled(byTestId("pairing-set-password-button"))).toBe(true);

    // During reconnect retries (`connecting`), keep the cached offer mounted, warning visible, and actions disabled.
    await act(async () => {
      connection.connecting();
    });

    await expect.poll(() => store.getSnapshot(serverId)?.connectionStatus).toBe("connecting");
    expect(queryTestId("pair-device-offline-alert")).not.toBeNull();
    expect(resolveInput(byTestId("pair-device-content")).value).toBe(
      "https://paseo.sh/pair#cached-offer",
    );
    expect(isDisabled(byTestId("pairing-set-password-button"))).toBe(true);

    await act(async () => {
      connection.reconnect();
    });

    await expect.poll(() => queryTestId("pair-device-offline-alert")).toBeNull();
    await expect.poll(() => isDisabled(byTestId("pairing-set-password-button"))).toBe(false);
  });
});
