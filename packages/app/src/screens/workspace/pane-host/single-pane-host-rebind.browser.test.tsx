import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useLayoutEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CommandCenterProvider } from "@/command-center/provider";
import { agentComposer } from "@/composer/agent-composer";
import { useDraftStore } from "@/stores/draft-store";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { i18n } from "@/i18n/i18next";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import {
  ComposerEditingSessionsProvider,
  WorkspaceComposerEditingSessionsProvider,
} from "@/composer/editing-session";
import { SheetPaneHostProvider } from "@/screens/workspace/sheet-pane/host";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { createDeferred } from "@/test-utils/deferred";
import { createTestIdleAgent } from "@/test/agent";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "@/test/connected-host";
import { PENDING_VIEWED_TIMELINE } from "@/test/viewed-timeline";
import type { StreamItem } from "@/types/stream";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { SinglePaneHost } from "./single-pane-host";

// The phone shell: one pane host that takes the next workspace in place. Web always draws the split
// layout, so the host is mounted here the way a phone's workspace body mounts it.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
ensurePanelsRegistered();

const SERVER_ID = "srv-rebind";
const SHEET_PANE_HOST = { isWorkspaceFocused: true };
const SAFE_AREA = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};
const GESTURE_ROOT_STYLE = { flex: 1, display: "flex" } as const;

interface TestWorkspace {
  workspace: WorkspaceRef;
  agentId: string;
}

function testWorkspace(name: string): TestWorkspace {
  return { workspace: workspaceRef(SERVER_ID, `ws-${name}`), agentId: `agent-${name}` };
}

let A = testWorkspace("a");
let B = testWorkspace("b");

function tab(tabId: string, target: WorkspaceTabTarget): WorkspaceTabDescriptor {
  return { key: tabId, tabId, kind: target.kind, target, state: undefined };
}

function agentTab(from: TestWorkspace): WorkspaceTabDescriptor {
  return tab(`tab-${from.agentId}`, { kind: "agent", agentId: from.agentId });
}

interface Shown {
  in: TestWorkspace;
  tabs: WorkspaceTabDescriptor[];
  activeTabId: string;
}

let container: HTMLDivElement;
let root: Root;
let runtimeStore: HostRuntimeStore;
let queryClient: QueryClient;
let screenModels: Map<string, ReturnType<typeof createTestWorkspaceScreenModel>>;
let workspaceCounter = 0;

function screenModel(workspace: WorkspaceRef) {
  let model = screenModels.get(workspace.key);
  if (!model) {
    model = createTestWorkspaceScreenModel(workspace);
    screenModels.set(workspace.key, model);
  }
  return model;
}

// Reads the screen in the very commit a switch produces, before any effect can clean it up.
let readCommit: (() => void) | null = null;

function CommitProbe() {
  useLayoutEffect(() => {
    readCommit?.();
  });
  return null;
}

/** What the app root provides, once for every workspace the pane host shows. */
function AppServices({ children }: { children: ReactNode }) {
  return (
    <GestureHandlerRootView style={GESTURE_ROOT_STYLE}>
      <QueryClientProvider client={queryClient}>
        <HostRuntimeStoreProvider store={runtimeStore}>
          <I18nextProvider i18n={i18n}>
            <SafeAreaProvider initialMetrics={SAFE_AREA}>{children}</SafeAreaProvider>
          </I18nextProvider>
        </HostRuntimeStoreProvider>
      </QueryClientProvider>
    </GestureHandlerRootView>
  );
}

function OverlayHosts({ children }: { children: ReactNode }) {
  return (
    <CoreActionsProvider>
      <ToastProvider>
        <PortalProvider>
          <BottomSheetModalProvider>
            {children}
            <PortalHost name="modal" />
          </BottomSheetModalProvider>
        </PortalProvider>
      </ToastProvider>
    </CoreActionsProvider>
  );
}

function ShellEnvironment({ children }: { children: ReactNode }) {
  return (
    <KeyboardShiftProvider>
      <ViewportProvider>
        <CommandCenterProvider>{children}</CommandCenterProvider>
      </ViewportProvider>
    </KeyboardShiftProvider>
  );
}

/** What the workspace screen provides: it follows the workspace on screen. */
function ShownWorkspace({
  workspace,
  tabIds,
  children,
}: {
  workspace: WorkspaceRef;
  tabIds: string[];
  children: ReactNode;
}) {
  return (
    <WorkspaceProvider workspace={workspace}>
      <WorkspaceScreenModelProvider model={screenModel(workspace)}>
        <SheetPaneHostProvider value={SHEET_PANE_HOST}>
          <ComposerEditingSessionsProvider>
            <WorkspaceComposerEditingSessionsProvider workspaceKey={workspace.key} tabIds={tabIds}>
              {children}
            </WorkspaceComposerEditingSessionsProvider>
          </ComposerEditingSessionsProvider>
        </SheetPaneHostProvider>
      </WorkspaceScreenModelProvider>
    </WorkspaceProvider>
  );
}

function paneStateFor(tabs: WorkspaceTabDescriptor[], activeTabId: string) {
  const derived = tabs.map((descriptor) => ({ descriptor }));
  return {
    pane: null,
    tabs: derived,
    focusedTabId: activeTabId,
    activeTabId,
    activeTab: derived.find((entry) => entry.descriptor.tabId === activeTabId) ?? null,
  };
}

async function show({ in: from, tabs, activeTabId }: Shown) {
  const tabIds = tabs.map((descriptor) => descriptor.tabId);
  await act(async () => {
    root.render(
      <AppServices>
        <OverlayHosts>
          <ShellEnvironment>
            <ShownWorkspace workspace={from.workspace} tabIds={tabIds}>
              <SinglePaneHost
                paneState={paneStateFor(tabs, activeTabId)}
                isWorkspaceFocused
                paneFocusSuspended={false}
                switchDestination={null}
              />
              <CommitProbe />
            </ShownWorkspace>
          </ShellEnvironment>
        </OverlayHosts>
      </AppServices>,
    );
  });
}

function showAgent(from: TestWorkspace) {
  const only = agentTab(from);
  return show({ in: from, tabs: [only], activeTabId: only.tabId });
}

function userMessage(agentId: string): StreamItem {
  return {
    kind: "user_message",
    id: `message-${agentId}`,
    messageId: `message-${agentId}`,
    text: `history of ${agentId}`,
    timestamp: new Date("2026-12-01T00:00:00.000Z"),
  };
}

function seedAgent(from: TestWorkspace, options: Partial<Agent> = {}) {
  const agent = createTestIdleAgent({
    serverId: SERVER_ID,
    id: from.agentId,
    workspaceId: from.workspace.workspaceId,
    title: from.agentId,
    model: "claude-opus-4-6",
  });
  const store = useSessionStore.getState();
  const agents = store.sessions[SERVER_ID]?.agents ?? new Map();
  store.setAgents(SERVER_ID, new Map([...agents, [agent.id, { ...agent, ...options }]]));
  store.applyAgentTimelineResponseState(SERVER_ID, agent.id, {
    items: [userMessage(agent.id)],
    head: [],
    range: null,
    older: "none",
    newer: false,
    synchronized: true,
    acknowledgedClientMessageIds: [],
  });
}

function seedSubagent(parent: TestWorkspace) {
  const agent = createTestIdleAgent({
    serverId: SERVER_ID,
    id: `child-${parent.agentId}`,
    workspaceId: parent.workspace.workspaceId,
    title: `child of ${parent.agentId}`,
  });
  const child = {
    ...agent,
    parentAgentId: parent.agentId,
    labels: { [PARENT_AGENT_ID_LABEL]: parent.agentId },
  };
  const store = useSessionStore.getState();
  const agents = store.sessions[SERVER_ID]?.agents ?? new Map();
  store.setAgents(SERVER_ID, new Map([...agents, [child.id, child]]));
}

const REWINDABLE: Agent["capabilities"] = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: true,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
  supportsRewindConversation: true,
};

/** A history long enough to scroll, ending in the agent's usual message. */
function seedHistory(agentId: string, earlier: number) {
  const items = Array.from({ length: earlier }, (_, index) => ({
    ...userMessage(agentId),
    id: `earlier-${index}-${agentId}`,
    messageId: `earlier-${index}-${agentId}`,
    text: `earlier message ${index}`,
  }));
  useSessionStore.getState().applyAgentTimelineResponseState(SERVER_ID, agentId, {
    items: [...items, userMessage(agentId)],
    head: [],
    range: null,
    older: "none",
    newer: false,
    synchronized: true,
    acknowledgedClientMessageIds: [],
  });
}

async function nextFrames() {
  await act(
    () =>
      new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
}

async function scrollableTimeline(): Promise<HTMLElement> {
  // The timeline's own scroller, which the web renderer names.
  const find = () => document.querySelector<HTMLElement>('[id^="agent-chat-scroll-web-"]');
  await expect
    .poll(() => {
      const list = find();
      return list && list.scrollHeight > list.clientHeight + 200 && list.scrollTop > 0;
    })
    .toBe(true);
  return find()!;
}

/** Switches to another workspace's agent and waits until its history is on screen. */
async function switchTo(to: TestWorkspace) {
  await showAgent(to);
  await expect.element(page.getByText(`history of ${to.agentId}`)).toBeVisible();
}

/** Switches, and returns what `read` saw in the first commit of the new agent. */
async function firstFrameOfSwitch<T>(to: TestWorkspace, read: () => T): Promise<T> {
  const frames: T[] = [];
  readCommit = () => frames.push(read());
  await showAgent(to);
  readCommit = null;
  return frames[0]!;
}

function onScreen(testId: string): boolean {
  return [...document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)].some((node) =>
    node.checkVisibility(),
  );
}

function pasteFile(file: File) {
  const clipboardData = new DataTransfer();
  clipboardData.items.add(file);
  composerTextbox().dispatchEvent(
    new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
  );
}

/**
 * Stands in for the microphone until the test ends: a silent stream the recorder can read,
 * handed out once `opened` settles.
 */
function fakeMicrophone(opened: Promise<void> = Promise.resolve()) {
  const context = new AudioContext();
  const { stream } = context.createMediaStreamDestination();
  const requested = createDeferred();
  const tracks: MediaStreamTrack[] = [];
  Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
    configurable: true,
    value: async () => {
      requested.resolve();
      await opened;
      const opening = stream.clone();
      tracks.push(...opening.getTracks());
      return opening;
    },
  });
  onTestFinished(async () => {
    Reflect.deleteProperty(navigator.mediaDevices, "getUserMedia");
    await context.close();
  });
  const trackStates = () => tracks.map((track) => track.readyState);
  return { requested: requested.promise, trackStates };
}

/** A daemon that takes dictated audio and never gets round to the transcript. */
function fakeDictationDaemon() {
  const listeners = new Set<(message: SessionOutboundMessage) => void>();
  const chunkStreams: string[] = [];
  const finishing: string[] = [];
  const started: string[] = [];
  const cancelled: string[] = [];
  const answers: Partial<DaemonClient> = {
    subscribeRawMessages: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    startDictationStream: async (dictationId) => {
      started.push(dictationId);
    },
    sendDictationStreamChunk: (dictationId, seq) => {
      chunkStreams.push(dictationId);
      queueMicrotask(() => {
        for (const listener of listeners) {
          listener({ type: "dictation_stream_ack", payload: { dictationId, ackSeq: seq } });
        }
      });
      return Promise.resolve();
    },
    finishDictationStream: (dictationId) => {
      finishing.push(dictationId);
      return new Promise(() => {});
    },
    cancelDictationStream: (dictationId) => {
      cancelled.push(dictationId);
    },
  };
  return { answers, started, chunkStreams, finishing, cancelled };
}

/**
 * A recorder whose last audio arrives when the test says. Its bytes are not WAV, so dictation asks
 * the browser to decode them, and the answer is the test's to give. Stands in until the test ends.
 */
function fakeRecorder() {
  const { createMediaStreamSource, decodeAudioData } = AudioContext.prototype;
  const realRecorder = window.MediaRecorder;
  const decodeRequested = createDeferred();
  const decoded = createDeferred<AudioBuffer>();
  const recordings: HeldRecorder[] = [];

  class HeldRecorder extends EventTarget {
    readonly mimeType = "audio/wav";
    state = "inactive";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    start() {
      this.state = "recording";
      recordings.push(this);
    }
    stop() {
      this.state = "inactive";
    }
  }

  // Without a stream source, dictation records through MediaRecorder.
  AudioContext.prototype.createMediaStreamSource = () => {
    throw new Error("No stream source");
  };
  AudioContext.prototype.decodeAudioData = () => {
    decodeRequested.resolve();
    return decoded.promise;
  };
  Object.defineProperty(window, "MediaRecorder", { configurable: true, value: HeldRecorder });
  onTestFinished(() => {
    Object.assign(AudioContext.prototype, { createMediaStreamSource, decodeAudioData });
    Object.defineProperty(window, "MediaRecorder", { configurable: true, value: realRecorder });
  });

  return {
    async handOver() {
      const [recording] = recordings;
      recording.ondataavailable?.({ data: new Blob(["compressed audio"]) });
      recording.dispatchEvent(new Event("stop"));
      await decodeRequested.promise;
      // One second of silence. Dictation passes it on in microtasks, all done by the next frame.
      decoded.resolve(new AudioBuffer({ length: 16_000, sampleRate: 16_000 }));
      await nextFrames();
    },
  };
}

/** A daemon with one saved profile, for the first of its models. */
function daemonWithProfile(): Partial<DaemonClient> {
  const config = MutableDaemonConfigSchema.parse({
    mcp: { injectIntoAgents: false },
    agentProfiles: [{ id: "review", name: "Review", provider: "claude", model: "claude-opus-4-6" }],
  });
  return {
    getDaemonConfig: async () => ({ requestId: "config", config }),
    // Saving a profile from a model also switches the agent to that model.
    setAgentModel: async () => {},
    patchDaemonConfig: async (patch) => ({
      requestId: "config",
      config: MutableDaemonConfigSchema.parse({ ...config, ...patch }),
    }),
  };
}

async function connect(
  answers?: Partial<DaemonClient>,
  features?: { agentProfiles: boolean; agentConfigApply: boolean },
) {
  const client = createConnectedHostClient({
    serverId: SERVER_ID,
    features: { providersSnapshot: true },
    connection: createHostConnection(),
    answers: {
      getProvidersSnapshot: async () => ({
        requestId: "providers",
        generatedAt: "2026-12-01T00:00:00.000Z",
        entries: [
          {
            provider: "claude",
            status: "ready",
            enabled: true,
            models: [
              { provider: "claude", id: "claude-opus-4-6", label: "Opus" },
              { provider: "claude", id: "claude-long", label: "Sonnet 4.6 1M" },
            ],
          },
        ],
      }),
      clearAgentAttention: async () => {},
      ...answers,
    },
  });
  runtimeStore = await connectHostRuntime({ serverId: SERVER_ID, client });
  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, client, 1);
  store.updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: "devbox",
    version: "0.23.0",
    features: { providersSnapshot: true, timelineRewindOperations: true, ...features },
    capabilities: {
      voice: {
        dictation: { enabled: true, reason: "" },
        voice: { enabled: false, reason: "" },
      },
    },
  });
  store.setViewedTimelineSync(SERVER_ID, {
    ...PENDING_VIEWED_TIMELINE,
    getAgentTimelineStatus: () => "ready",
  });
  seedAgent(A);
  seedAgent(B);
}

beforeEach(async () => {
  await page.viewport(390, 844);
  // Drafts and editing sessions outlive a test, so every test works in workspaces of its own.
  workspaceCounter += 1;
  A = testWorkspace(`a${workspaceCounter}`);
  B = testWorkspace(`b${workspaceCounter}`);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  screenModels = new Map();
  container = document.createElement("div");
  container.style.cssText = "position:relative;width:390px;height:800px;display:flex";
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  for (const model of screenModels.values()) model.dispose();
  container.remove();
  runtimeStore.syncHosts([]);
  useSessionStore.getState().clearSession(SERVER_ID);
});

function visible(testId: string): HTMLElement {
  const nodes = [...document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];
  const shown = nodes.filter((node) => node.checkVisibility());
  if (shown.length !== 1) throw new Error(`Expected one visible ${testId}, found ${shown.length}`);
  return shown[0]!;
}

function composer() {
  return visible("message-input-root");
}

function composerTextbox(): HTMLElement {
  const textbox = composer().querySelector<HTMLElement>('[role="textbox"]');
  if (!textbox) throw new Error("The composer has no textbox");
  return textbox;
}

function composerText(): string {
  const copy = composerTextbox().cloneNode(true) as HTMLElement;
  for (const placeholder of copy.querySelectorAll(".cm-placeholder")) placeholder.remove();
  return copy.textContent ?? "";
}

async function typeInComposer(text: string) {
  await userEvent.click(composerTextbox());
  await userEvent.keyboard(text);
  await expect.poll(composerText).toContain(text);
}

describe("a pane host that takes the next workspace in place", () => {
  it("keeps the composer mounted and gives the next agent its own timeline", async () => {
    await connect();
    await showAgent(A);
    await expect.element(page.getByText(`history of ${A.agentId}`)).toBeVisible();
    const kept = {
      composer: composer(),
      textbox: composerTextbox(),
      model: visible("combined-model-selector"),
    };
    const timeline = visible("agent-chat-scroll");

    await showAgent(B);

    await expect.element(page.getByText(`history of ${B.agentId}`)).toBeVisible();
    expect(composer()).toBe(kept.composer);
    expect(composerTextbox()).toBe(kept.textbox);
    expect(visible("combined-model-selector")).toBe(kept.model);
    expect(visible("agent-chat-scroll")).not.toBe(timeline);
    expect(page.getByText(`history of ${A.agentId}`).query()).toBeNull();
  });

  it("gives each agent its own draft and caret from the first frame", async () => {
    await connect();
    await switchTo(A);
    await typeInComposer("hello world");
    await userEvent.keyboard("{ArrowLeft}".repeat(6));

    await expect(firstFrameOfSwitch(B, composerText)).resolves.toBe("");
    await typeInComposer("for b");

    await expect(firstFrameOfSwitch(A, composerText)).resolves.toBe("hello world");
    composerTextbox().focus();
    await userEvent.keyboard("X");
    await expect.poll(composerText).toBe("helloX world");

    await expect(firstFrameOfSwitch(B, composerText)).resolves.toBe("for b");
  });

  it("does not hand the focused composer to the next agent", async () => {
    await connect();
    await switchTo(A);
    await typeInComposer("typing");
    expect(composer().contains(document.activeElement)).toBe(true);

    await switchTo(B);

    expect(composer().contains(document.activeElement)).toBe(false);
  });

  it("keeps a send error with the agent that failed", async () => {
    await connect({
      sendAgentMessage: async () => {
        throw new Error("The host refused the message");
      },
    });
    await switchTo(A);
    await typeInComposer("first");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("The host refused the message")).toBeVisible();

    await expect(firstFrameOfSwitch(B, () => onScreen("composer-error"))).resolves.toBe(false);
    expect(onScreen("composer-error")).toBe(false);
  });

  it("finishes a send that is still on its way with the agent it was for", async () => {
    const slow = createDeferred<Awaited<ReturnType<DaemonClient["sendAgentMessage"]>>>();
    const sent: string[] = [];
    await connect({
      sendAgentMessage: async (agentId, text) => {
        sent.push(`${agentId}: ${text}`);
        return agentId === A.agentId ? slow.promise : {};
      },
    });
    await switchTo(A);
    await typeInComposer("first for a");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => sent).toEqual([`${A.agentId}: first for a`]);

    await switchTo(B);
    await typeInComposer("for b");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => sent).toContain(`${B.agentId}: for b`);
    await act(async () => slow.reject(new Error("The host went away")));

    expect(composerText()).toBe("");
    expect(onScreen("composer-error")).toBe(false);
    await switchTo(A);
    await expect.poll(composerText).toBe("first for a");
  });

  it("finishes an upload in the draft it started in", async () => {
    const upload = createDeferred<Awaited<ReturnType<DaemonClient["uploadFile"]>>>();
    await connect({ uploadFile: () => upload.promise });
    await switchTo(A);
    pasteFile(new File(["notes"], "notes.txt", { type: "text/plain" }));
    await expect.poll(() => onScreen("composer-pending-file-attachment")).toBe(true);

    await expect(
      firstFrameOfSwitch(B, () => onScreen("composer-pending-file-attachment")),
    ).resolves.toBe(false);
    await act(async () =>
      upload.resolve({
        requestId: "upload-1",
        error: null,
        file: {
          type: "uploaded_file",
          id: "file-1",
          fileName: "notes.txt",
          mimeType: "text/plain",
          size: 5,
          path: "/uploads/notes.txt",
        },
      }),
    );

    expect(onScreen("composer-file-attachment-pill")).toBe(false);
    await switchTo(A);
    await expect.poll(() => onScreen("composer-file-attachment-pill")).toBe(true);
  });

  it("restores a rewound message to the agent that was rewound", async () => {
    // A wide pane draws the rewind menu as a dropdown; tests draw no bottom sheet.
    await page.viewport(820, 844);
    const rewind = createDeferred<Awaited<ReturnType<DaemonClient["rewindAgent"]>>>();
    const rewound: string[] = [];
    await connect({
      rewindAgent: (agentId) => {
        rewound.push(agentId);
        return rewind.promise;
      },
    });
    const source = testWorkspace(`rewind${workspaceCounter}`);
    seedAgent(source, { capabilities: REWINDABLE });
    seedHistory(B.agentId, 60);
    await switchTo(source);
    await userEvent.hover(page.getByText(`history of ${source.agentId}`));
    await userEvent.click(page.getByTestId("rewind-menu-trigger"));
    await userEvent.click(page.getByTestId("rewind-menu-conversation"));
    await expect.poll(() => rewound).toEqual([source.agentId]);

    await showAgent(B);
    const list = await scrollableTimeline();
    // The timeline holds itself at the end until a reader scrolls up, so turn the wheel first.
    // Stop halfway: reaching the start would load older history and move the reader again.
    list.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
    list.scrollTop /= 2;
    list.dispatchEvent(new Event("scroll"));
    // A wide pane focuses the composer it switches to; drop that, so only the rewind could.
    await nextFrames();
    (document.activeElement as HTMLElement | null)?.blur();
    const readingAt = list.scrollTop;
    expect(readingAt).toBeLessThan(list.scrollHeight - list.clientHeight - 200);
    await act(async () =>
      rewind.resolve({ requestId: "rewind", agentId: source.agentId, ok: true, error: null }),
    );
    // The restore reaches the rewound agent's draft while the next agent is still on screen.
    const sourceDraft = buildDraftStoreKey({ serverId: SERVER_ID, agentId: source.agentId });
    await expect
      .poll(() => useDraftStore.getState().getDraftInput(sourceDraft)?.text)
      .toBe(`history of ${source.agentId}`);
    await nextFrames();

    expect(composerText()).toBe("");
    expect(composer().contains(document.activeElement)).toBe(false);
    expect(list.scrollTop).toBe(readingAt);
    await showAgent(source);
    await expect.poll(composerText).toBe(`history of ${source.agentId}`);
  });

  it("closes the model sheet of the agent it leaves", async () => {
    // Tests draw no bottom sheet. A tablet draws the same control as a dialog, in the same pane.
    await page.viewport(820, 844);
    await connect();
    await switchTo(A);
    const trigger = visible("combined-model-selector");
    await userEvent.click(trigger);
    await expect.poll(() => onScreen("agent-controls-model-sheet")).toBe(true);

    await showAgent(B);

    await expect.poll(() => onScreen("agent-controls-model-sheet")).toBe(false);
  });

  it("closes the profile editor of the agent it leaves", async () => {
    await page.viewport(820, 844);
    await connect(daemonWithProfile(), { agentProfiles: true, agentConfigApply: true });
    await switchTo(A);
    await userEvent.click(visible("combined-model-selector"));
    await userEvent.click(visible("agent-controls-model"));
    await expect.poll(() => onScreen("model-edit-profile-claude-claude-opus-4-6")).toBe(true);
    await userEvent.click(visible("model-edit-profile-claude-claude-opus-4-6"));
    await expect.poll(() => onScreen("agent-profile-edit-modal")).toBe(true);

    await showAgent(B);

    await expect.poll(() => onScreen("agent-profile-edit-modal")).toBe(false);
  });

  it("drops the saved-profile toast of the agent it leaves", async () => {
    await page.viewport(820, 844);
    await connect(daemonWithProfile(), { agentProfiles: true, agentConfigApply: true });
    await switchTo(A);
    await userEvent.click(visible("combined-model-selector"));
    await userEvent.click(visible("agent-controls-model"));
    await expect.poll(() => onScreen("model-create-profile-claude-claude-long")).toBe(true);
    await userEvent.click(visible("model-create-profile-claude-claude-long"));
    // Its Edit button would open the editor for the agent the profile was saved from.
    await expect.poll(() => onScreen("model-profile-created-toast")).toBe(true);

    await showAgent(B);

    await expect.poll(() => onScreen("model-profile-created-toast")).toBe(false);
  });

  it("drops a focus request for an agent the composer has left", async () => {
    await page.viewport(820, 844);
    await connect();
    await switchTo(A);
    await userEvent.click(visible("combined-model-selector"));
    await expect.poll(() => onScreen("agent-controls-model-sheet")).toBe(true);
    // A plugin asks for the cursor, which first closes the sheet; the user moves on meanwhile.
    const request = agentComposer(SERVER_ID, A.agentId).focus({ selection: { start: 0, end: 0 } });
    const refused = expect(request).rejects.toThrow("could not take focus");

    await showAgent(B);

    await refused;
  });

  it("shows the whole model name of the next agent", async () => {
    // The phone has room for either name, so a cut one means a width kept from the last agent.
    await connect();
    await switchTo(A);
    const label = () => visible("combined-model-selector-model-label");
    await expect.poll(() => label().textContent).toBe("Opus");
    const longName = testWorkspace(`long${workspaceCounter}`);
    seedAgent(longName, { model: "claude-long" });

    await switchTo(longName);

    await expect.poll(() => label().textContent).toBe("Sonnet 4.6 1M");
    await expect.poll(() => label().scrollWidth - label().clientWidth).toBe(0);
  });

  it("never shows the last agent's missing screen on the next one", async () => {
    await connect({ fetchAgent: async () => null });
    const missing = testWorkspace(`missing${workspaceCounter}`);
    await showAgent(missing);
    await expect.poll(() => onScreen("agent-not-found")).toBe(true);

    await expect(firstFrameOfSwitch(B, () => onScreen("agent-not-found"))).resolves.toBe(false);
  });

  it("cancels the dictation of the agent it leaves", async () => {
    fakeMicrophone();
    const recorder = fakeRecorder();
    const daemon = fakeDictationDaemon();
    await connect(daemon.answers);
    await switchTo(A);
    await userEvent.click(page.getByRole("button", { name: "Start dictation" }));
    await expect.poll(() => daemon.started).toHaveLength(1);

    // The reset runs before the first paint, so look once the switch has flushed.
    await showAgent(B);
    expect(page.getByRole("button", { name: "Cancel dictation" }).query()).toBeNull();

    await expect.poll(() => daemon.cancelled).toEqual(daemon.started);
    // The stream is cancelled, and the recorder's last audio must not open another.
    await recorder.handOver();
    expect(daemon.started).toHaveLength(1);
  });

  it("drops a recording still opening for the agent it leaves", async () => {
    const opened = createDeferred();
    const microphone = fakeMicrophone(opened.promise);
    const daemon = fakeDictationDaemon();
    await connect(daemon.answers);
    await switchTo(A);
    await userEvent.click(page.getByRole("button", { name: "Start dictation" }));
    await microphone.requested;

    await showAgent(B);
    await act(async () => opened.resolve());

    // Startup has run through once it has let go of the microphone it was given.
    await expect.poll(microphone.trackStates).toEqual(["ended"]);

    expect(page.getByRole("button", { name: "Cancel dictation" }).query()).toBeNull();
    expect(daemon.started).toEqual([]);
  });

  it("dictates to the next agent while the last one's transcript is still on its way", async () => {
    fakeMicrophone();
    const daemon = fakeDictationDaemon();
    await connect(daemon.answers);
    await switchTo(A);
    await userEvent.click(page.getByRole("button", { name: "Start dictation" }));
    await expect.poll(() => daemon.chunkStreams, { timeout: 5_000 }).not.toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Insert transcription", exact: true }));
    await expect.poll(() => daemon.finishing).toHaveLength(1);

    await showAgent(B);
    await userEvent.click(page.getByRole("button", { name: "Start dictation" }));

    await expect.element(page.getByRole("button", { name: "Cancel dictation" })).toBeVisible();
  });

  it("keeps a recalled message to the agent it was recalled for", async () => {
    await connect();
    await switchTo(A);
    await userEvent.click(composerTextbox());
    await userEvent.keyboard("{ArrowUp}");
    await expect.poll(composerText).toBe(`history of ${A.agentId}`);

    // The same words typed for the next agent are a draft, so ArrowDown must not clear them.
    await switchTo(B);
    await typeInComposer(`history of ${A.agentId}`);
    await userEvent.keyboard("{ArrowDown}");
    expect(composerText()).toBe(`history of ${A.agentId}`);
  });

  it("closes the subagent list of the agent it leaves", async () => {
    await page.viewport(820, 844);
    await connect();
    seedSubagent(A);
    seedSubagent(B);
    await switchTo(A);
    await userEvent.click(page.getByTestId("subagents-track-header"));
    await expect.poll(() => onScreen(`subagents-track-row-child-${A.agentId}`)).toBe(true);

    await showAgent(B);

    await expect.poll(() => onScreen("subagents-track-header")).toBe(true);
    expect(onScreen(`subagents-track-row-child-${A.agentId}`)).toBe(false);
    expect(onScreen(`subagents-track-row-child-${B.agentId}`)).toBe(false);
  });

  it("moves between an archived agent and a live one", async () => {
    await connect();
    const archived = testWorkspace(`archived${workspaceCounter}`);
    seedAgent(archived, { archivedAt: new Date("2026-12-02T00:00:00.000Z") });
    await switchTo(A);
    await typeInComposer("kept for a");

    await switchTo(archived);
    await expect.poll(() => onScreen("agent-archived-callout")).toBe(true);
    expect(onScreen("message-input-root")).toBe(false);

    await switchTo(A);
    expect(onScreen("agent-archived-callout")).toBe(false);
    await expect.poll(composerText).toBe("kept for a");
  });

  it("comes back to an agent through another workspace's terminal", async () => {
    await connect();
    await switchTo(A);
    await typeInComposer("kept for a");

    const terminal = tab("tab-terminal", { kind: "terminal", terminalId: "terminal-1" });
    await show({ in: B, tabs: [terminal], activeTabId: terminal.tabId });
    expect(onScreen("message-input-root")).toBe(false);

    await switchTo(A);
    await expect.poll(composerText).toBe("kept for a");
    await typeInComposer(" still");
    await expect.poll(composerText).toBe("kept for a still");
  });

  it("turns a draft tab into the agent it started, then leaves for another workspace", async () => {
    await connect();
    const draft = tab(`tab-${A.agentId}`, { kind: "draft", draftId: `draft-${A.agentId}` });
    await show({ in: A, tabs: [draft], activeTabId: draft.tabId });
    await expect.poll(() => onScreen("message-input-root")).toBe(true);
    await typeInComposer("a new agent");

    await switchTo(A);
    await expect.poll(composerText).toBe("");

    await switchTo(B);
    await expect.poll(composerText).toBe("");
    await show({ in: A, tabs: [draft], activeTabId: draft.tabId });
    await expect.poll(composerText).toBe("a new agent");
  });
});
