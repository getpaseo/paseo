/** @vitest-environment jsdom */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushDraftPersistStorage, useDraftStore } from "@/stores/draft-store";
import { DraftStoreStateSchema } from "@/stores/draft-store/state";
import { submitAgentInput } from "@/composer/submit";
import type { AttachmentMetadata, ComposerAttachment } from "@/attachments/types";
import { createWorkspaceFileAttachment } from "@/attachments/workspace-file";

const { asyncStorage, useAgentFormStateSpy, garbageCollectAttachmentsSpy } = vi.hoisted(() => ({
  asyncStorage: new Map<string, string>(),
  useAgentFormStateSpy: vi.fn(),
  garbageCollectAttachmentsSpy: vi.fn(async (_input: { referencedIds: ReadonlySet<string> }) => {}),
}));

vi.hoisted(() => {
  (globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;
});

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => asyncStorage.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      asyncStorage.set(key, value);
    },
    removeItem: async (key: string) => {
      asyncStorage.delete(key);
    },
  },
}));

vi.mock("@/attachments/service", () => ({
  garbageCollectAttachments: (input: { referencedIds: ReadonlySet<string> }) =>
    garbageCollectAttachmentsSpy(input),
}));

vi.mock("@/hooks/use-agent-form-state", () => ({
  useAgentFormState: (...args: unknown[]) => {
    useAgentFormStateSpy(...args);
    return {
      selectedServerId: "host-1",
      selectedProvider: "codex",
      setProviderFromUser: () => undefined,
      selectedMode: "auto",
      setModeFromUser: () => undefined,
      selectedModel: "",
      setModelFromUser: () => undefined,
      selectedThinkingOptionId: "",
      setThinkingOptionFromUser: () => undefined,
      workingDir: "/repo",
      providerDefinitions: [
        { id: "codex", label: "Codex", modes: [{ id: "auto", label: "Auto" }] },
      ],
      providerDefinitionMap: new Map(),
      agentDefinition: undefined,
      modeOptions: [{ id: "auto", label: "Auto" }],
      availableModels: [
        {
          provider: "codex",
          id: "gpt-5.4",
          label: "gpt-5.4",
          isDefault: true,
          defaultThinkingOptionId: "high",
          thinkingOptions: [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
          ],
        },
      ],
      allProviderModels: new Map([
        [
          "codex",
          [
            {
              provider: "codex",
              id: "gpt-5.4",
              label: "gpt-5.4",
              isDefault: true,
              defaultThinkingOptionId: "high",
              thinkingOptions: [
                { id: "medium", label: "Medium" },
                { id: "high", label: "High", isDefault: true },
              ],
            },
          ],
        ],
      ]),
      modelSelectorProviders: [
        {
          id: "codex",
          label: "Codex",
          modelSelection: {
            kind: "models",
            rows: [
              {
                favoriteKey: "codex:gpt-5.4",
                provider: "codex",
                providerLabel: "Codex",
                modelId: "gpt-5.4",
                modelLabel: "gpt-5.4",
                isDefault: true,
              },
            ],
          },
        },
      ],
      isAllModelsLoading: false,
      isProviderModelsRefreshing: false,
      availableThinkingOptions: [
        { id: "medium", label: "Medium" },
        { id: "high", label: "High", isDefault: true },
      ],
      isModelLoading: false,
      modelError: null,
      refreshProviderModels: () => undefined,
      setProviderAndModelFromUser: () => undefined,
      workingDirIsEmpty: false,
      persistFormPreferences: async () => undefined,
    };
  },
}));

const mountedRoots = new Set<Root>();
function createTestRoot(container: HTMLElement): Root {
  const root = createRoot(container);
  mountedRoots.add(root);
  return root;
}

afterEach(async () => {
  await act(async () => {
    for (const root of mountedRoots) root.unmount();
    mountedRoots.clear();
  });
});

type DraftRecordForTest = ReturnType<typeof useDraftStore.getState>["drafts"][string];

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  value: true,
  configurable: true,
});
const { useAgentInputDraft, useLiveAgentInputDraft } = await import("./input-draft");

function imageAttachmentsOnly(
  attachments: ComposerAttachment[],
): Extract<ComposerAttachment, { kind: "image" }>[] {
  return attachments.filter(
    (entry): entry is Extract<ComposerAttachment, { kind: "image" }> => entry.kind === "image",
  );
}

describe("useAgentInputDraft live contract", () => {
  beforeEach(() => {
    asyncStorage.clear();
    useAgentFormStateSpy.mockClear();
    document.body.innerHTML = "<div id='root'></div>";
    localStorage.clear();

    useDraftStore.setState({
      drafts: {},
      createModalDraft: null,
      attachmentFocusRequestByDraftKey: {},
      textReplacementRequestByDraftKey: {},
    });
  });

  it("hydrates persisted text and attachments and returns draft-mode composer state for a caller-provided key", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    const image: AttachmentMetadata = {
      id: "attachment-1",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "attachments/1",
      createdAt: 1,
      fileName: "image.png",
      byteSize: 128,
    };

    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) {
        throw new Error("Expected hook result");
      }
      return latest;
    }

    function Probe({ draftKey }: { draftKey: string }) {
      latest = useAgentInputDraft({
        draftKey,
        composer: {
          initialServerId: "host-1",
          isVisible: true,
          lockedWorkingDir: "/repo",
        },
      });
      return null;
    }

    const queryClient = new QueryClient();
    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }

    let root: Root | null = createTestRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <Probe draftKey="draft:setup" />
        </QueryClientProvider>,
      );
    });

    expect(getLatest().composerState?.agentControls.selectedProvider).toBe("codex");
    expect(getLatest().composerState?.commandDraft).toEqual({
      status: "ready",
      config: {
        provider: "codex",
        cwd: "/repo",
        modeId: "auto",
        model: "gpt-5.4",
        thinkingOptionId: "high",
      },
    });

    const hydratedTextReplacement = getLatest().textReplacement;
    // The editor applies a retained caret to the hydrated text, so hydration announces itself.
    expect(hydratedTextReplacement.kind).toBe("hydrated");
    expect(hydratedTextReplacement.documentKey).toBe("draft:setup");

    await act(async () => {
      getLatest().editText("hello world");
      getLatest().setAttachments([{ kind: "image", metadata: image }]);
    });

    expect(getLatest().textReplacement).toBe(hydratedTextReplacement);

    await act(async () => {
      getLatest().replaceText("replacement text");
    });

    expect(getLatest().textReplacement).not.toBe(hydratedTextReplacement);
    expect(getLatest().textReplacement.kind).toBe("replace");
    expect(getLatest().textReplacement.text).toBe("replacement text");

    await act(async () => {
      getLatest().editText("hello world");
    });

    await act(async () => {
      root!.unmount();
    });

    root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe draftKey="draft:setup" />
        </QueryClientProvider>,
      );
    });

    expect(getLatest().textSource.getSnapshot()).toBe("hello world");
    expect(getLatest().attachments).toEqual([{ kind: "image", metadata: image }]);
  });

  it("migrates legacy image drafts to image attachments on hydration", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    const image: AttachmentMetadata = {
      id: "legacy-image",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "attachments/legacy-image",
      createdAt: 10,
      fileName: "legacy.png",
      byteSize: 512,
    };

    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) {
        throw new Error("Expected hook result");
      }
      return latest;
    }

    useDraftStore.setState({
      drafts: {
        "draft:legacy": {
          input: {
            text: "legacy text",
            images: [image],
          },
          lifecycle: "active",
          updatedAt: Date.now(),
          version: 1,
        } as unknown as DraftRecordForTest,
      },
      createModalDraft: null,
    });

    function Probe() {
      latest = useAgentInputDraft({ draftKey: "draft:legacy" });
      return null;
    }

    const queryClient = new QueryClient();
    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }

    const root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    expect(getLatest().textSource.getSnapshot()).toBe("legacy text");
    expect(getLatest().attachments).toEqual([{ kind: "image", metadata: image }]);
    expect(useDraftStore.getState().drafts["draft:legacy"]?.input).toEqual({
      text: "legacy text",
      attachments: [{ kind: "image", metadata: image }],
    });
  });

  it("hydrates drafts saved by old builds with cwd", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    const githubIssue: ComposerAttachment = {
      kind: "github_issue",
      item: {
        kind: "issue",
        number: 42,
        title: "Unify attachments",
        url: "https://github.com/paseo/paseo/issues/42",
        state: "open",
        body: "body",
        labels: ["composer"],
      },
    };

    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) {
        throw new Error("Expected hook result");
      }
      return latest;
    }

    useDraftStore.setState({
      drafts: {
        "draft:new-shape": {
          input: {
            text: "new text",
            attachments: [githubIssue],
            cwd: "/persisted",
          },
          lifecycle: "active",
          updatedAt: Date.now(),
          version: 1,
        } as unknown as DraftRecordForTest,
      },
      createModalDraft: null,
    });

    function Probe() {
      latest = useAgentInputDraft({ draftKey: "draft:new-shape" });
      return null;
    }

    const queryClient = new QueryClient();
    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }

    const root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    expect(getLatest().textSource.getSnapshot()).toBe("new text");
    expect(getLatest().attachments).toEqual([githubIssue]);

    await act(async () => {
      root.unmount();
    });

    expect(useDraftStore.getState().drafts["draft:new-shape"]?.input).toEqual({
      text: "new text",
      attachments: [githubIssue],
      cwd: "/persisted",
    });
  });

  it("updates and persists attachments through setAttachments", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    const image: AttachmentMetadata = {
      id: "next-image",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "attachments/next-image",
      createdAt: 11,
    };

    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) {
        throw new Error("Expected hook result");
      }
      return latest;
    }

    let renders = 0;
    function Probe() {
      renders += 1;
      latest = useAgentInputDraft({ draftKey: "draft:attachments" });
      return null;
    }

    const queryClient = new QueryClient();
    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }

    const root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      getLatest().editText("with attachment");
      getLatest().setAttachments([{ kind: "image", metadata: image }]);
    });

    expect(getLatest().attachments).toEqual([{ kind: "image", metadata: image }]);
    const readPersistedInput = () => useDraftStore.getState().drafts["draft:attachments"]?.input;
    await act(async () => {
      // Web text publication occurs after paint; attachments save immediately.
      await expect.poll(readPersistedInput).toEqual({
        text: "with attachment",
        attachments: [{ kind: "image", metadata: image }],
      });
    });
    const settledRenders = renders;
    const attached = getLatest().attachments;
    const source = getLatest().textSource;
    let textNotifications = 0;
    const unsubscribe = source.subscribe(() => {
      textNotifications += 1;
    });
    await act(async () => {
      getLatest().editText("with attachment\n");
      await expect.poll(source.getSnapshot).toBe("with attachment\n");
    });
    expect(renders).toBe(settledRenders);
    expect(getLatest().attachments).toBe(attached);
    expect(getLatest().textSource).toBe(source);
    expect(textNotifications).toBe(1);
    unsubscribe();
    await act(async () => {
      root.unmount();
    });
  });

  it("attaches to an unmounted legacy draft without losing its input", async () => {
    const image: AttachmentMetadata = {
      id: "legacy-image",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "attachments/legacy-image",
      createdAt: 10,
    };
    useDraftStore.setState({
      drafts: {
        "draft:legacy-workspace-file": {
          input: { text: "legacy text", images: [image] },
          lifecycle: "active",
          updatedAt: Date.now(),
          version: 1,
        } as unknown as DraftRecordForTest,
      },
    });

    await useDraftStore.getState().attachWorkspaceFile({
      draftKey: "draft:legacy-workspace-file",
      attachment: createWorkspaceFileAttachment({ path: "src/app.ts" }),
    });

    expect(useDraftStore.getState().getDraftInput("draft:legacy-workspace-file")).toEqual({
      text: "legacy text",
      attachments: [
        { kind: "image", metadata: image },
        createWorkspaceFileAttachment({ path: "src/app.ts" }),
      ],
    });
  });

  it("shows text another module put in the draft while the input is retained off screen", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) throw new Error("Expected hook result");
      return latest;
    }
    function Probe() {
      latest = useAgentInputDraft({ draftKey: "draft:replaced" });
      return null;
    }
    const container = document.getElementById("root");
    if (!container) throw new Error("Missing root container");
    const root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <Probe />
        </QueryClientProvider>,
      );
    });
    const before = getLatest().textReplacement.key;

    await act(async () => {
      useDraftStore.getState().replaceDraftText({ draftKey: "draft:replaced", text: "from away" });
    });

    expect(getLatest().textReplacement).toMatchObject({ kind: "replace", text: "from away" });
    expect(getLatest().textReplacement.key).not.toBe(before);
    expect(getLatest().textSource.getSnapshot()).toBe("from away");
  });

  it("adds to the text of an open draft, and starts over once the draft was sent", () => {
    const draftKey = "draft:updated";
    const { stageDraftText, updateDraftText, clearDraftInput } = useDraftStore.getState();
    const addWord = (current: string) => `${current}|added`;
    const text = () => useDraftStore.getState().drafts[draftKey].input.text;

    // The input stages its keystrokes, and the update must not lose them.
    stageDraftText({ draftKey, text: "typed" });
    updateDraftText({ draftKey, update: addWord });
    expect(text()).toBe("typed|added");

    clearDraftInput({ draftKey, lifecycle: "sent" });
    updateDraftText({ draftKey, update: addWord });
    expect(text()).toBe("|added");
  });

  it("names the draft its text belongs to from the first render with a new key", async () => {
    const published: string[] = [];
    function Probe({ draftKey }: { draftKey: string }) {
      const { textReplacement } = useAgentInputDraft({ draftKey });
      published.push(`${textReplacement.kind}:${textReplacement.documentKey}`);
      return null;
    }

    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }
    const queryClient = new QueryClient();
    const root = createTestRoot(container);
    const show = (draftKey: string) =>
      act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <Probe draftKey={draftKey} />
          </QueryClientProvider>,
        );
      });

    await show("draft:first");
    published.length = 0;
    await show("draft:second");

    expect(published[0]).toBe("initial:draft:second");
    expect(published.at(-1)).toBe("hydrated:draft:second");
  });

  it("clear resets text and attachments", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    const image: AttachmentMetadata = {
      id: "clear-image",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "attachments/clear-image",
      createdAt: 12,
    };

    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) {
        throw new Error("Expected hook result");
      }
      return latest;
    }

    function Probe() {
      latest = useAgentInputDraft({ draftKey: "draft:clear" });
      return null;
    }

    const queryClient = new QueryClient();
    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }

    const root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      getLatest().editText("queued message");
      getLatest().setAttachments([{ kind: "image", metadata: image }]);
    });

    await act(async () => {
      getLatest().clear("sent");
    });

    expect(getLatest().textSource.getSnapshot()).toBe("");
    expect(getLatest().attachments).toEqual([]);
    expect(useDraftStore.getState().drafts["draft:clear"]?.input).toEqual({
      text: "",
      attachments: [],
    });
  });

  it("clears drafts with sent and abandoned lifecycle tombstones", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    const sentImage: AttachmentMetadata = {
      id: "attachment-sent",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "attachments/sent",
      createdAt: 2,
    };

    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) {
        throw new Error("Expected hook result");
      }
      return latest;
    }

    function Probe() {
      latest = useAgentInputDraft({ draftKey: "draft:lifecycle" });
      return null;
    }

    const queryClient = new QueryClient();
    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }

    const root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      getLatest().editText("queued message");
      getLatest().setAttachments([{ kind: "image", metadata: sentImage }]);
    });

    await act(async () => {
      getLatest().clear("sent");
    });

    expect(getLatest().textSource.getSnapshot()).toBe("");
    expect(getLatest().attachments).toEqual([]);
    expect(useDraftStore.getState().drafts["draft:lifecycle"]).toMatchObject({
      lifecycle: "sent",
      input: { text: "", attachments: [] },
    });

    await act(async () => {
      getLatest().editText("draft again");
    });

    await act(async () => {
      getLatest().clear("abandoned");
    });

    expect(useDraftStore.getState().drafts["draft:lifecycle"]).toMatchObject({
      lifecycle: "abandoned",
      input: { text: "", attachments: [] },
    });
  });

  it("useLiveAgentInputDraft skips useAgentFormState and switches drafts in one synchronous render pass", async () => {
    const published: string[] = [];
    let latest: ReturnType<typeof useLiveAgentInputDraft> | null = null;
    function getLatest(): ReturnType<typeof useLiveAgentInputDraft> {
      if (!latest) throw new Error("Expected live draft result");
      return latest;
    }
    let rendersDuringSwitch = 0;

    function Probe({ draftKey }: { draftKey: string }) {
      rendersDuringSwitch += 1;
      latest = useLiveAgentInputDraft(draftKey);
      published.push(`${latest.textReplacement.kind}:${latest.textReplacement.documentKey}`);
      return null;
    }

    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }
    const root = createTestRoot(container);

    await act(async () => {
      root.render(<Probe draftKey="agent:first" />);
    });

    expect(useAgentFormStateSpy).not.toHaveBeenCalled();
    expect(getLatest().composerState).toBeNull();
    expect(getLatest().textReplacement.kind).toBe("hydrated");

    // Switching away after hydration must execute a single initial render (no render-phase retry)
    // before the async hydration effect settles.
    published.length = 0;
    rendersDuringSwitch = 0;
    await act(async () => {
      root.render(<Probe draftKey="agent:second" />);
    });

    expect(useAgentFormStateSpy).not.toHaveBeenCalled();
    expect(published[0]).toBe("initial:agent:second");
    expect(published.at(-1)).toBe("hydrated:agent:second");
    // 1 initial switch render + 1 hydration completion render = 2 total (no render-phase retry!).
    expect(rendersDuringSwitch).toBe(2);
  });

  it("keeps the pre-send active draft persisted across >200ms throttle and flushDraftPersistStorage until send settles", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
      garbageCollectAttachmentsSpy.mockClear();

      const draftKey = "agent:in-flight-persist";
      const image: AttachmentMetadata = {
        id: "img-in-flight",
        mimeType: "image/png",
        storageType: "native-file",
        storageKey: "/document/paseo-native-attachments/img-in-flight.png",
        createdAt: 100,
      };
      const readStoredDraft = () => {
        const raw = asyncStorage.get("paseo-drafts");
        expect(raw).toBeTruthy();
        const envelope = JSON.parse(raw!) as { version: number; state: unknown };
        const parsed = DraftStoreStateSchema.parse(envelope.state);
        return parsed.drafts[draftKey];
      };

      let latest: ReturnType<typeof useLiveAgentInputDraft> | null = null;
      function getLatest() {
        if (!latest) throw new Error("Expected live draft result");
        return latest;
      }
      function Probe() {
        latest = useLiveAgentInputDraft(draftKey);
        return null;
      }

      const container = document.getElementById("root")!;
      const root = createTestRoot(container);
      await act(async () => {
        root.render(<Probe />);
      });

      await act(async () => {
        useDraftStore.getState().editDraftText({ draftKey, text: "send me" });
        getLatest().setAttachments([{ kind: "image", metadata: image }]);
      });
      await flushDraftPersistStorage();
      expect(readStoredDraft()).toMatchObject({
        lifecycle: "active",
        input: { text: "send me", attachments: [{ kind: "image", metadata: image }] },
      });

      // Advance past the 200ms throttle so clearing writes synchronously to AsyncStorage.
      vi.advanceTimersByTime(300);

      let resolveDeliver!: () => void;
      const deliverPromise = new Promise<void>((resolve) => {
        resolveDeliver = resolve;
      });
      let submitPromise!: Promise<string>;
      await act(async () => {
        submitPromise = submitAgentInput<ComposerAttachment>({
          message: "send me",
          attachments: [{ kind: "image", metadata: image }],
          isAgentRunning: false,
          canSubmit: true,
          holdDraftForSend: getLatest().holdForSend,
          queueMessage: async () => {},
          submitMessage: () => deliverPromise,
          getDraftRevision: getLatest().getRevision,
          clearDraft: getLatest().clear,
          setUserInput: (text) => useDraftStore.getState().editDraftText({ draftKey, text }),
          setAttachments: (next) => getLatest().setAttachments(imageAttachmentsOnly(next)),
          setSendError: () => {},
          setIsProcessing: () => {},
        });
      });

      // Composer is visually cleared in memory while delivery is in flight.
      expect(getLatest().textSource.getSnapshot()).toBe("");
      expect(useDraftStore.getState().drafts[draftKey]).toMatchObject({
        lifecycle: "abandoned",
        input: { text: "", attachments: [] },
      });

      // Persisted storage still holds the pre-send active draft both synchronously and after flush.
      expect(readStoredDraft()).toMatchObject({
        lifecycle: "active",
        input: { text: "send me", attachments: [{ kind: "image", metadata: image }] },
      });
      await flushDraftPersistStorage();
      expect(readStoredDraft()).toMatchObject({
        lifecycle: "active",
        input: { text: "send me", attachments: [{ kind: "image", metadata: image }] },
      });

      // Simulate eviction mid-send: wipe memory and rehydrate from AsyncStorage.
      const savedRaw = asyncStorage.get("paseo-drafts")!;
      await act(async () => {
        useDraftStore.setState({ drafts: {}, createModalDraft: null });
        asyncStorage.set("paseo-drafts", savedRaw);
        await useDraftStore.persist.rehydrate();
        await vi.runAllTimersAsync();
      });

      expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({
        text: "send me",
        attachments: [{ kind: "image", metadata: image }],
      });
      expect(garbageCollectAttachmentsSpy).toHaveBeenCalled();
      const lastGcCall = garbageCollectAttachmentsSpy.mock.calls.at(-1)?.[0];
      expect(lastGcCall?.referencedIds.has("img-in-flight")).toBe(true);

      await act(async () => {
        resolveDeliver();
        await submitPromise;
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the hold and persists sent after flushDraftPersistStorage when delivery succeeds", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2027-01-01T00:01:00.000Z"));
      const draftKey = "agent:in-flight-sent";
      const readStoredDraft = () => {
        const raw = asyncStorage.get("paseo-drafts");
        const envelope = JSON.parse(raw!) as { state: unknown };
        return DraftStoreStateSchema.parse(envelope.state).drafts[draftKey];
      };

      let latest: ReturnType<typeof useLiveAgentInputDraft> | null = null;
      function getLatest() {
        if (!latest) throw new Error("Expected live draft result");
        return latest;
      }
      function Probe() {
        latest = useLiveAgentInputDraft(draftKey);
        return null;
      }

      const root = createTestRoot(document.getElementById("root")!);
      await act(async () => {
        root.render(<Probe />);
      });

      useDraftStore.getState().editDraftText({ draftKey, text: "will send" });
      await flushDraftPersistStorage();

      let resolveDeliver!: () => void;
      const submitPromise = submitAgentInput<ComposerAttachment>({
        message: "will send",
        attachments: [],
        isAgentRunning: false,
        canSubmit: true,
        holdDraftForSend: getLatest().holdForSend,
        queueMessage: async () => {},
        submitMessage: () =>
          new Promise<void>((resolve) => {
            resolveDeliver = resolve;
          }),
        getDraftRevision: getLatest().getRevision,
        clearDraft: getLatest().clear,
        setUserInput: (text) => useDraftStore.getState().editDraftText({ draftKey, text }),
        setAttachments: () => getLatest().setAttachments([]),
        setSendError: () => {},
        setIsProcessing: () => {},
      });

      // Within the 200ms throttle window, flushDraftPersistStorage still writes the pre-send draft.
      await flushDraftPersistStorage();
      expect(readStoredDraft()).toMatchObject({
        lifecycle: "active",
        input: { text: "will send", attachments: [] },
      });

      resolveDeliver();
      await submitPromise;
      await flushDraftPersistStorage();
      expect(readStoredDraft()).toMatchObject({
        lifecycle: "sent",
        input: { text: "", attachments: [] },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the hold when the user edits mid-send and keeps the new draft even if deleted or when the old send settles", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2027-01-01T00:02:00.000Z"));
      const draftKey = "agent:in-flight-edit";
      const readStoredDraft = () => {
        const raw = asyncStorage.get("paseo-drafts");
        const envelope = JSON.parse(raw!) as { state: unknown };
        return DraftStoreStateSchema.parse(envelope.state).drafts[draftKey];
      };

      let latest: ReturnType<typeof useLiveAgentInputDraft> | null = null;
      function getLatest() {
        if (!latest) throw new Error("Expected live draft result");
        return latest;
      }
      function Probe() {
        latest = useLiveAgentInputDraft(draftKey);
        return null;
      }

      const root = createTestRoot(document.getElementById("root")!);
      await act(async () => {
        root.render(<Probe />);
      });

      useDraftStore.getState().editDraftText({ draftKey, text: "first draft" });
      await flushDraftPersistStorage();
      vi.advanceTimersByTime(300);

      let rejectFirst!: (error: Error) => void;
      const firstSubmit = submitAgentInput<ComposerAttachment>({
        message: "first draft",
        attachments: [],
        isAgentRunning: false,
        canSubmit: true,
        holdDraftForSend: getLatest().holdForSend,
        queueMessage: async () => {},
        submitMessage: () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          }),
        getDraftRevision: getLatest().getRevision,
        clearDraft: getLatest().clear,
        setUserInput: (text) => useDraftStore.getState().editDraftText({ draftKey, text }),
        setAttachments: () => getLatest().setAttachments([]),
        setSendError: () => {},
        setIsProcessing: () => {},
      });

      expect(readStoredDraft()).toMatchObject({
        lifecycle: "active",
        input: { text: "first draft", attachments: [] },
      });

      // User starts typing a new draft mid-send.
      useDraftStore.getState().editDraftText({ draftKey, text: "second draft" });
      await flushDraftPersistStorage();
      expect(readStoredDraft()).toMatchObject({
        lifecycle: "active",
        input: { text: "second draft", attachments: [] },
      });

      // Old send fails after user edited: second draft stays intact.
      rejectFirst(new Error("offline"));
      await expect(firstSubmit).resolves.toBe("failed");
      await flushDraftPersistStorage();
      expect(readStoredDraft()).toMatchObject({
        lifecycle: "active",
        input: { text: "second draft", attachments: [] },
      });

      // User sends second draft and edits while it is in flight, then clears back to empty:
      // the old hold must stay released so the cleared state persists as abandoned.
      let resolveSecond!: () => void;
      const secondSubmit = submitAgentInput<ComposerAttachment>({
        message: "second draft",
        attachments: [],
        isAgentRunning: false,
        canSubmit: true,
        holdDraftForSend: getLatest().holdForSend,
        queueMessage: async () => {},
        submitMessage: () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
        getDraftRevision: getLatest().getRevision,
        clearDraft: getLatest().clear,
        setUserInput: (text) => useDraftStore.getState().editDraftText({ draftKey, text }),
        setAttachments: () => getLatest().setAttachments([]),
        setSendError: () => {},
        setIsProcessing: () => {},
      });

      useDraftStore.getState().editDraftText({ draftKey, text: "temp" });
      useDraftStore.getState().editDraftText({ draftKey, text: "" });
      await flushDraftPersistStorage();
      expect(readStoredDraft()).toMatchObject({
        lifecycle: "abandoned",
        input: { text: "", attachments: [] },
      });

      resolveSecond();
      await secondSubmit;
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores and persists the active draft when delivery fails", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2027-01-01T00:03:00.000Z"));
      const draftKey = "agent:in-flight-fail";
      const image: AttachmentMetadata = {
        id: "img-fail",
        mimeType: "image/png",
        storageType: "native-file",
        storageKey: "/document/paseo-native-attachments/img-fail.png",
        createdAt: 200,
      };
      const readStoredDraft = () => {
        const raw = asyncStorage.get("paseo-drafts");
        const envelope = JSON.parse(raw!) as { state: unknown };
        return DraftStoreStateSchema.parse(envelope.state).drafts[draftKey];
      };

      let latest: ReturnType<typeof useLiveAgentInputDraft> | null = null;
      function getLatest() {
        if (!latest) throw new Error("Expected live draft result");
        return latest;
      }
      function Probe() {
        latest = useLiveAgentInputDraft(draftKey);
        return null;
      }

      const root = createTestRoot(document.getElementById("root")!);
      await act(async () => {
        root.render(<Probe />);
      });

      await act(async () => {
        useDraftStore.getState().editDraftText({ draftKey, text: "retry me" });
        getLatest().setAttachments([{ kind: "image", metadata: image }]);
      });
      await flushDraftPersistStorage();
      vi.advanceTimersByTime(300);

      let rejectDeliver!: (error: Error) => void;
      let submitPromise!: Promise<string>;
      await act(async () => {
        submitPromise = submitAgentInput<ComposerAttachment>({
          message: "retry me",
          attachments: [{ kind: "image", metadata: image }],
          isAgentRunning: false,
          canSubmit: true,
          holdDraftForSend: getLatest().holdForSend,
          queueMessage: async () => {},
          submitMessage: () =>
            new Promise<void>((_resolve, reject) => {
              rejectDeliver = reject;
            }),
          getDraftRevision: getLatest().getRevision,
          clearDraft: getLatest().clear,
          setUserInput: (text) => useDraftStore.getState().editDraftText({ draftKey, text }),
          setAttachments: (next) => getLatest().setAttachments(imageAttachmentsOnly(next)),
          setSendError: () => {},
          setIsProcessing: () => {},
        });
      });

      expect(readStoredDraft()).toMatchObject({
        lifecycle: "active",
        input: { text: "retry me", attachments: [{ kind: "image", metadata: image }] },
      });

      await act(async () => {
        rejectDeliver(new Error("boom"));
        await expect(submitPromise).resolves.toBe("failed");
      });
      await flushDraftPersistStorage();

      expect(readStoredDraft()).toMatchObject({
        lifecycle: "active",
        input: { text: "retry me", attachments: [{ kind: "image", metadata: image }] },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let an earlier overlapping send release a newer send's hold", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2027-01-01T00:04:00.000Z"));
      const draftKey = "agent:in-flight-overlap";
      const readStoredDraft = () => {
        const raw = asyncStorage.get("paseo-drafts");
        const envelope = JSON.parse(raw!) as { state: unknown };
        return DraftStoreStateSchema.parse(envelope.state).drafts[draftKey];
      };

      let latest: ReturnType<typeof useLiveAgentInputDraft> | null = null;
      function getLatest() {
        if (!latest) throw new Error("Expected live draft result");
        return latest;
      }
      function Probe() {
        latest = useLiveAgentInputDraft(draftKey);
        return null;
      }

      const root = createTestRoot(document.getElementById("root")!);
      await act(async () => {
        root.render(<Probe />);
      });

      useDraftStore.getState().editDraftText({ draftKey, text: "first" });
      await flushDraftPersistStorage();
      vi.advanceTimersByTime(300);

      let resolveFirst!: () => void;
      const firstSubmit = submitAgentInput<ComposerAttachment>({
        message: "first",
        attachments: [],
        isAgentRunning: false,
        canSubmit: true,
        holdDraftForSend: getLatest().holdForSend,
        queueMessage: async () => {},
        submitMessage: () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          }),
        getDraftRevision: getLatest().getRevision,
        clearDraft: getLatest().clear,
        setUserInput: (text) => useDraftStore.getState().editDraftText({ draftKey, text }),
        setAttachments: () => getLatest().setAttachments([]),
        setSendError: () => {},
        setIsProcessing: () => {},
      });

      useDraftStore.getState().editDraftText({ draftKey, text: "second" });
      await flushDraftPersistStorage();
      vi.advanceTimersByTime(300);

      let resolveSecond!: () => void;
      const secondSubmit = submitAgentInput<ComposerAttachment>({
        message: "second",
        attachments: [],
        isAgentRunning: false,
        canSubmit: true,
        holdDraftForSend: getLatest().holdForSend,
        queueMessage: async () => {},
        submitMessage: () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
        getDraftRevision: getLatest().getRevision,
        clearDraft: getLatest().clear,
        setUserInput: (text) => useDraftStore.getState().editDraftText({ draftKey, text }),
        setAttachments: () => getLatest().setAttachments([]),
        setSendError: () => {},
        setIsProcessing: () => {},
      });

      // Earlier send finishes first; the second draft must stay held on disk.
      resolveFirst();
      await firstSubmit;
      vi.advanceTimersByTime(300);
      await flushDraftPersistStorage();
      expect(readStoredDraft()).toMatchObject({
        lifecycle: "active",
        input: { text: "second", attachments: [] },
      });

      resolveSecond();
      await secondSubmit;
      await flushDraftPersistStorage();
      expect(readStoredDraft()).toMatchObject({
        lifecycle: "sent",
        input: { text: "", attachments: [] },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
