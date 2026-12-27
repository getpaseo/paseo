// The composer with the native prompt editor, which web files resolve over. The web editor keeps
// one input for every draft, so only this pairing shows which of the composer's keys replaces it.
import React, { useCallback, useLayoutEffect } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { TextInputProps } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerEditingSession } from "@/composer/editing-session";
import { ComposerKeyboardScopeProvider, useComposerKeyboardScope } from "@/composer/keyboard-scope";
import type { TextReplacement } from "@/composer/types";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { createMemoryRouteLocationStore, RouteLocationProvider } from "@/navigation/route-location";
import {
  PresentedWorkspaceProvider,
  useDeckWorkspace,
} from "@/screens/workspace/presented-workspace";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import {
  expectPassiveEffectsAfterTaskEnd,
  flushScheduler,
  useWorkspaceCommitEvents,
} from "@/test/scheduler-split";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { LayoutCommitDeferralProvider } from "@/utils/layout-commit-deferral";
import { spyForwardRefRenders } from "@/test/spy-forward-ref-render";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { MessageInput } from "./input";

const DICTATION_TARGET = { key: "draft", sendsTo: "draft", open: null };

vi.stubGlobal("React", React);

type NativeProps = Pick<
  TextInputProps,
  "defaultValue" | "onChangeText" | "onSelectionChange" | "onFocus"
>;

/** Every native text view that has rendered, with the listeners it was last given. */
const nativeViews = vi.hoisted(() => new Map<HTMLTextAreaElement, NativeProps>());
const nativeMetrics = vi.hoisted(() => ({ blurCalls: 0, mountCount: 0 }));

vi.mock("@/rich-text/prompt/prompt-editor", () =>
  vi.importActual("@/rich-text/prompt/prompt-editor.tsx"),
);

vi.mock("@/components/ui/text-input/text-input", () =>
  vi.importActual("@/components/ui/text-input/text-input.native.tsx"),
);

// The platform's text view. It can report to the listeners it had after it is gone.
vi.mock("@mattermost/react-native-paste-input", async () => {
  const {
    forwardRef,
    useImperativeHandle,
    useLayoutEffect: useMockLayoutEffect,
    useRef,
  } = await import("react");
  return {
    default: forwardRef<unknown, NativeProps>(function NativeTextView(props, ref) {
      const elementRef = useRef<HTMLTextAreaElement>(null);
      useImperativeHandle(
        ref,
        () => ({
          focus: () => elementRef.current?.focus(),
          blur: () => {
            nativeMetrics.blurCalls += 1;
            elementRef.current?.blur();
          },
          isFocused: () => document.activeElement === elementRef.current,
          replaceText: (text: string) => {
            if (elementRef.current) elementRef.current.value = text;
          },
        }),
        [],
      );
      useMockLayoutEffect(() => {
        nativeMetrics.mountCount += 1;
      }, []);
      useMockLayoutEffect(() => {
        if (elementRef.current) nativeViews.set(elementRef.current, props);
      });
      return <textarea ref={elementRef} defaultValue={props.defaultValue} />;
    }),
  };
});

afterEach(() => {
  cleanup();
  nativeViews.clear();
  nativeMetrics.blurCalls = 0;
  nativeMetrics.mountCount = 0;
});

const NO_ATTACHMENTS: [] = [];
function getNoAttachmentMenuItems(): [] {
  return NO_ATTACHMENTS;
}

function noop() {}

function draft(documentKey: string, revision: number, text: string): TextReplacement {
  const kind = revision === 0 ? "initial" : "hydrated";
  return { kind, documentKey, key: `${documentKey}:${revision}`, text };
}

/** What the composer's owner was told. */
function createOwner() {
  const changes: string[] = [];
  const selections: { start: number; end: number }[] = [];
  return {
    changes,
    selections,
    onChangeText: (text: string) => void changes.push(text),
    onSelectionChange: (selection: { start: number; end: number }) =>
      void selections.push(selection),
  };
}

function renderComposer(first: TextReplacement, phoneMenu?: React.ReactElement) {
  const owner = createOwner();
  const session = new ComposerEditingSession();
  const composer = (shown: TextReplacement) => (
    <CoreRegistriesProvider>
      <ViewportProvider>
        <ToastProvider>
          <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget>
            <MessageInput
              editingSession={session}
              phoneMenu={phoneMenu}
              value={shown.text}
              textReplacement={shown}
              onChangeText={owner.onChangeText}
              onSelectionChange={owner.onSelectionChange}
              onSubmit={noop}
              attachments={NO_ATTACHMENTS}
              getAttachmentMenuItems={getNoAttachmentMenuItems}
              cwd="/workspace"
              client={null}
              defaultSendBehavior="interrupt"
              sendShortcut="enter"
              dictationTarget={DICTATION_TARGET}
              muteAudioWhileDictating={false}
            />
          </ComposerKeyboardScopeProvider>
        </ToastProvider>
      </ViewportProvider>
    </CoreRegistriesProvider>
  );
  const view = render(composer(first));
  return {
    owner,
    session,
    container: view.container,
    show: (next: TextReplacement) => view.rerender(composer(next)),
    input: () => view.container.querySelector("textarea")!,
  };
}

/** What the platform reports when the text and caret of `view` change. */
function report(view: NativeProps, text: string, caret: number) {
  act(() => {
    view.onChangeText?.(text);
    view.onSelectionChange?.({
      nativeEvent: { selection: { start: caret, end: caret } },
    } as Parameters<NonNullable<TextInputProps["onSelectionChange"]>>[0]);
  });
}

describe("composer with the native prompt editor", () => {
  it("keeps the focused editor and its selection as the iPhone controls leave and return", () => {
    const composer = renderComposer(
      draft("a", 0, "my draft"),
      <button type="button" data-testid="phone-add">
        Add
      </button>,
    );
    const editor = composer.input();
    editor.focus();
    editor.setSelectionRange(3, 6);
    for (const fullscreen of [true, false]) {
      act(() => composer.session.setFullscreen(fullscreen));
      expect(composer.container.querySelector('[data-testid="composer-glass"]') !== null).toBe(
        !fullscreen,
      );
      expect(composer.container.querySelector('[data-testid="phone-add"]') !== null).toBe(
        !fullscreen,
      );
      expect(composer.input()).toBe(editor);
      expect(document.activeElement).toBe(editor);
      expect(editor.value).toBe("my draft");
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([3, 6]);
    }
  });

  it("gives another draft its own input, deaf to the last one", () => {
    const composer = renderComposer(draft("a", 0, "from a"));
    const first = composer.input();
    const listenersOfA = nativeViews.get(first)!;
    report(listenersOfA, "typed in a", 10);
    expect(composer.owner.changes).toEqual(["typed in a"]);
    expect(composer.owner.selections).toEqual([{ start: 10, end: 10 }]);

    composer.show(draft("b", 0, "from b"));
    report(listenersOfA, "reported late", 3);

    expect(composer.input()).not.toBe(first);
    expect(composer.input().value).toBe("from b");
    expect(composer.owner.changes).toEqual(["typed in a"]);
    expect(composer.owner.selections).toEqual([{ start: 10, end: 10 }]);
  });

  it("keeps the input while the same draft loads its stored text", () => {
    const composer = renderComposer(draft("b", 0, ""));
    const first = composer.input();

    composer.show(draft("b", 1, "stored draft"));

    expect(composer.input()).toBe(first);
    expect(composer.input().value).toBe("stored draft");
  });

  it("reuses the input across empty-to-empty switches and remounts once a draft holds text", () => {
    const composer = renderComposer(draft("a", 0, ""));
    const first = composer.input();

    // Pristine empty -> empty reuses the native input instance.
    composer.show(draft("b", 0, ""));
    expect(composer.input()).toBe(first);
    expect(composer.input().value).toBe("");

    // Hydrating draft b loads its text into the input and marks it non-empty.
    composer.show(draft("b", 1, "saved in b"));
    expect(composer.input()).toBe(first);
    expect(composer.input().value).toBe("saved in b");

    // Switching back to empty draft a now mounts a fresh input, deaf to late edits from b.
    const listenersOfB = nativeViews.get(first)!;
    composer.show(draft("a", 0, ""));
    const fresh = composer.input();
    expect(fresh).not.toBe(first);
    expect(fresh.value).toBe("");

    report(listenersOfB, "late from b", 11);
    expect(composer.owner.changes).toEqual([]);
  });

  it("remounts and drops a delayed first edit after focusing an empty draft and switching to another empty draft", () => {
    const composer = renderComposer(draft("a", 0, ""));
    const first = composer.input();
    const listenersOfA = nativeViews.get(first)!;
    act(() => {
      listenersOfA.onFocus?.({} as Parameters<NonNullable<TextInputProps["onFocus"]>>[0]);
    });

    composer.show(draft("b", 0, ""));
    expect(composer.input()).not.toBe(first);

    report(listenersOfA, "late first keystroke", 20);
    expect(composer.owner.changes).toEqual([]);
    expect(composer.owner.selections).toEqual([]);
  });

  it("renders MessageInput once per draft switch, hydration, and explicit replacement", () => {
    const renderSpy = spyForwardRefRenders(MessageInput);
    try {
      const composer = renderComposer(draft("a", 0, ""));
      expect(renderSpy).toHaveBeenCalledTimes(1);

      // Workspace switch: initial -> initial must execute MessageInput once (not 3x).
      renderSpy.mockClear();
      composer.show(draft("b", 0, ""));
      expect(renderSpy).toHaveBeenCalledTimes(1);

      // Hydration of same draft updates text and executes once.
      renderSpy.mockClear();
      composer.show(draft("b", 1, "hydrated draft"));
      expect(renderSpy).toHaveBeenCalledTimes(1);
      expect(composer.input().value).toBe("hydrated draft");

      // Explicit replacement keeps undo history (same resetKey) and executes once.
      const beforeReplace = composer.input();
      renderSpy.mockClear();
      composer.show({
        kind: "replace",
        documentKey: "b",
        key: "b:2",
        text: "replaced text",
      });
      expect(renderSpy).toHaveBeenCalledTimes(1);
      expect(composer.input()).toBe(beforeReplace);
      expect(composer.input().value).toBe("replaced text");

      // Switching away from non-empty draft executes once and loads the next draft cleanly.
      renderSpy.mockClear();
      composer.show(draft("c", 0, "from c"));
      expect(renderSpy).toHaveBeenCalledTimes(1);
      expect(composer.input().value).toBe("from c");
    } finally {
      renderSpy.mockRestore();
    }
  });
});

describe("workspace switch split leaks", () => {
  const WS_A = workspaceRef("srv", "ws-a");
  const WS_B = workspaceRef("srv", "ws-b");

  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) {
      flushSync(() => root?.unmount());
      root = null;
    }
    host?.remove();
    host = null;
  });

  function mountSplitComposer() {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const routeStore = createMemoryRouteLocationStore("/");
    const events: string[] = [];
    const focusChanges: boolean[] = [];
    const focusChangesDuringLayout: Record<string, boolean[]> = {};
    const owner = createOwner();
    const sessions = {
      "ws-a": new ComposerEditingSession(),
      "ws-b": new ComposerEditingSession(),
    };
    const drafts: Record<string, TextReplacement> = {
      "ws-a": draft("ws-a", 0, ""),
      "ws-b": draft("ws-b", 0, ""),
    };

    function ScopedComposer({ workspace }: { workspace: WorkspaceRef }) {
      const { reportInputFocus } = useComposerKeyboardScope();
      const shown = drafts[workspace.workspaceId];
      const editingSession = sessions[workspace.workspaceId as "ws-a" | "ws-b"];

      useWorkspaceCommitEvents(events, workspace.workspaceId);
      useLayoutEffect(() => {
        focusChangesDuringLayout[workspace.workspaceId] = [...focusChanges];
      }, [workspace.workspaceId]);

      const handleFocusChange = useCallback(
        (focused: boolean) => {
          focusChanges.push(focused);
          reportInputFocus(focused);
        },
        [reportInputFocus],
      );

      // Persist live edits back into the active workspace's draft (matching useDraftStore) so
      // returning to the workspace proves whether switching preserved or cleared the draft.
      const handleChangeText = useCallback(
        (text: string) => {
          owner.onChangeText(text);
          drafts[workspace.workspaceId] = draft(workspace.workspaceId, 0, text);
        },
        [workspace.workspaceId],
      );

      return (
        <MessageInput
          editingSession={editingSession}
          value={shown.text}
          textReplacement={shown}
          onChangeText={handleChangeText}
          onSelectionChange={owner.onSelectionChange}
          onFocusChange={handleFocusChange}
          onSubmit={noop}
          attachments={NO_ATTACHMENTS}
          getAttachmentMenuItems={getNoAttachmentMenuItems}
          cwd="/workspace"
          client={null}
          defaultSendBehavior="interrupt"
          sendShortcut="enter"
          dictationTarget={DICTATION_TARGET}
          muteAudioWhileDictating={false}
        />
      );
    }

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      return (
        <CoreRegistriesProvider>
          <ViewportProvider>
            <ToastProvider>
              <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget>
                <LayoutCommitDeferralProvider value={deckWorkspace?.key ?? null}>
                  {deckWorkspace ? <ScopedComposer workspace={deckWorkspace} /> : null}
                </LayoutCommitDeferralProvider>
              </ComposerKeyboardScopeProvider>
            </ToastProvider>
          </ViewportProvider>
        </CoreRegistriesProvider>
      );
    }

    return {
      events,
      focusChanges,
      focusChangesDuringLayout,
      drafts,
      owner,
      renderWorkspace: (workspace: WorkspaceRef) => {
        flushSync(() => {
          routeStore.setPathname(
            buildHostWorkspaceRoute(workspace.serverId, workspace.workspaceId),
          );
          root?.render(
            <RouteLocationProvider store={routeStore}>
              <PresentedWorkspaceProvider>
                <Harness routeWorkspace={workspace} />
              </PresentedWorkspaceProvider>
            </RouteLocationProvider>,
          );
        });
      },
      input: () => host!.querySelector("textarea")!,
    };
  }

  it("switches away from a focused composer without leaking passive effects while still blurring and resetting focus", async () => {
    const mounted = mountSplitComposer();
    mounted.renderWorkspace(WS_A);
    await flushScheduler();

    // Focus workspace A's composer (simulating a mobile send with blurOnSubmit=false).
    const inputA = mounted.input();
    const listenersOfA = nativeViews.get(inputA)!;
    flushSync(() => {
      inputA.focus();
      listenersOfA.onFocus?.({} as Parameters<NonNullable<TextInputProps["onFocus"]>>[0]);
    });
    expect(document.activeElement).toBe(inputA);
    expect(mounted.focusChanges).toEqual([true]);

    mounted.events.length = 0;
    const blurCallsBefore = nativeMetrics.blurCalls;

    // Switch WS_A -> WS_B through the deferred workspace deck.
    mounted.renderWorkspace(WS_B);
    await flushScheduler();

    expectPassiveEffectsAfterTaskEnd(mounted.events, { fromId: "ws-a", toId: "ws-b" });
    expect(nativeMetrics.blurCalls).toBeGreaterThan(blurCallsBefore);
    expect(document.activeElement).not.toBe(inputA);
    // Focus loss notification is deferred out of Commit 1 layout and fires right after commit.
    expect(mounted.focusChangesDuringLayout["ws-b"]).toEqual([true]);
    expect(mounted.focusChanges).toEqual([true, false]);
  });

  it("switches from an unsent non-empty draft to an empty hydrated draft without leaking passive effects and preserves the draft", async () => {
    const mounted = mountSplitComposer();
    mounted.drafts["ws-b"] = draft("ws-b", 1, "");
    mounted.renderWorkspace(WS_A);
    await flushScheduler();

    // Type an unsent multiline draft in workspace A.
    const inputA = mounted.input();
    const listenersOfA = nativeViews.get(inputA)!;
    flushSync(() => {
      listenersOfA.onChangeText?.("unsent draft\nline 2");
    });
    expect(mounted.owner.changes).toEqual(["unsent draft\nline 2"]);

    mounted.events.length = 0;
    const mountsBefore = nativeMetrics.mountCount;

    // Switch to workspace B whose draft is already hydrated as empty.
    mounted.renderWorkspace(WS_B);
    await flushScheduler();

    expectPassiveEffectsAfterTaskEnd(mounted.events, { fromId: "ws-a", toId: "ws-b" });
    expect(mounted.input().value).toBe("");
    // Leaving A must not publish a clear back to the draft owner.
    expect(mounted.owner.changes).toEqual(["unsent draft\nline 2"]);
    // PromptEditor mounts one fresh input for ws-b without an extra EditingTextInput.reset() remount.
    expect(nativeMetrics.mountCount).toBe(mountsBefore + 1);

    // Switching back to workspace A without reseeding confirms the owner's draft survived intact.
    mounted.events.length = 0;
    mounted.renderWorkspace(WS_A);
    await flushScheduler();

    expectPassiveEffectsAfterTaskEnd(mounted.events, { fromId: "ws-b", toId: "ws-a" });
    expect(mounted.input().value).toBe("unsent draft\nline 2");
  });

  it("reloads same-document resetKey hydration during a deferred switch commit without leaking passive effects", async () => {
    const mounted = mountSplitComposer();
    // Share the same documentKey across the transition so PromptEditor keeps DocumentEditor mounted
    // and exercises useResetKey inside the deferred workspace-switch commit.
    mounted.drafts["ws-a"] = draft("shared-doc", 0, "");
    mounted.drafts["ws-b"] = draft("shared-doc", 1, "stored draft");
    mounted.renderWorkspace(WS_A);
    await flushScheduler();

    const firstInput = mounted.input();
    mounted.events.length = 0;

    mounted.renderWorkspace(WS_B);
    await flushScheduler();

    expectPassiveEffectsAfterTaskEnd(mounted.events, { fromId: "ws-a", toId: "ws-b" });
    expect(mounted.input()).toBe(firstInput);
    expect(mounted.input().value).toBe("stored draft");
  });
});
