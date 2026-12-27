// The composer with the native prompt editor, which web files resolve over. The web editor keeps
// one input for every draft, so only this pairing shows which of the composer's keys replaces it.
import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import type { TextInputProps } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import type { TextReplacement } from "@/composer/types";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { MessageInput } from "./input";

vi.stubGlobal("React", React);

type NativeProps = Pick<
  TextInputProps,
  "defaultValue" | "onChangeText" | "onSelectionChange" | "onFocus"
>;

/** Every native text view that has rendered, with the listeners it was last given. */
const nativeViews = vi.hoisted(() => new Map<HTMLTextAreaElement, NativeProps>());

vi.mock("@/rich-text/prompt/prompt-editor", () =>
  vi.importActual("@/rich-text/prompt/prompt-editor.tsx"),
);

vi.mock("@/components/ui/text-input/text-input", () =>
  vi.importActual("@/components/ui/text-input/text-input.native.tsx"),
);

// The platform's text view. It can report to the listeners it had after it is gone.
vi.mock("@mattermost/react-native-paste-input", async () => {
  const { forwardRef, useImperativeHandle, useLayoutEffect, useRef } = await import("react");
  return {
    default: forwardRef<unknown, NativeProps>(function NativeTextView(props, ref) {
      const elementRef = useRef<HTMLTextAreaElement>(null);
      useImperativeHandle(
        ref,
        () => ({
          focus: () => elementRef.current?.focus(),
          blur: () => elementRef.current?.blur(),
          isFocused: () => document.activeElement === elementRef.current,
          replaceText: (text: string) => {
            if (elementRef.current) elementRef.current.value = text;
          },
        }),
        [],
      );
      useLayoutEffect(() => {
        if (elementRef.current) nativeViews.set(elementRef.current, props);
      });
      return <textarea ref={elementRef} defaultValue={props.defaultValue} />;
    }),
  };
});

afterEach(() => {
  cleanup();
  nativeViews.clear();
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

function renderComposer(first: TextReplacement) {
  const owner = createOwner();
  const composer = (shown: TextReplacement) => (
    <CoreRegistriesProvider>
      <ViewportProvider>
        <ToastProvider>
          <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget>
            <MessageInput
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
});
