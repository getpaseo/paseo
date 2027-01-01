// @vitest-environment jsdom
import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installAnimationFrameDriver,
  type AnimationFrameDriver,
} from "@/test-utils/animation-frame-driver";

const state = vi.hoisted(() => ({
  hasSoftwareKeyboard: false,
  overlayOpen: false,
}));

vi.mock("@/constants/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/constants/platform")>();
  return {
    ...actual,
    isWeb: false,
  };
});

vi.mock("@/keyboard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/keyboard")>();
  return {
    ...actual,
    get hasSoftwareKeyboard() {
      return state.hasSoftwareKeyboard;
    },
    hasFocusManagingOverlayAbove: () => state.overlayOpen,
  };
});

import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import { MessageInputAutoFocus, type FocusableInputRef } from "./auto-focus";

function createTestRegistries() {
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  return { actions, scopes };
}

function renderAutoFocus({
  registries,
  enabled,
  isPaneFocused,
  autoFocusKey,
  textInputRef,
}: {
  registries: ReturnType<typeof createTestRegistries>;
  enabled: boolean;
  isPaneFocused: boolean;
  autoFocusKey?: string;
  textInputRef: FocusableInputRef;
}) {
  return (
    <ActionRegistryProvider actions={registries.actions} scopes={registries.scopes}>
      <ComposerKeyboardScopeProvider
        isPaneFocused={isPaneFocused}
        isActiveComposer={isPaneFocused}
        isCommandCenterTarget={isPaneFocused}
      >
        <MessageInputAutoFocus
          enabled={enabled}
          autoFocusKey={autoFocusKey}
          textInputRef={textInputRef}
        />
      </ComposerKeyboardScopeProvider>
    </ActionRegistryProvider>
  );
}

describe("MessageInputAutoFocus (non-web)", () => {
  let registries: ReturnType<typeof createTestRegistries>;
  let frames: AnimationFrameDriver;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    registries = createTestRegistries();
    state.hasSoftwareKeyboard = false;
    state.overlayOpen = false;
    frames = installAnimationFrameDriver();
  });

  afterEach(() => {
    cleanup();
    frames.restore();
    vi.unstubAllGlobals();
  });

  it("focuses on mount, on warm pane focus restore, and on autoFocusKey change without a software keyboard", () => {
    let focused = false;
    const focus = vi.fn(() => {
      focused = true;
    });
    const textInputRef: FocusableInputRef = {
      current: { focus, isFocused: () => focused },
    };

    const view = render(
      renderAutoFocus({
        registries,
        enabled: true,
        isPaneFocused: true,
        autoFocusKey: "ws-1:0",
        textInputRef,
      }),
    );

    expect(focus).not.toHaveBeenCalled();
    frames.flushUntilIdle();
    expect(focus).toHaveBeenCalledTimes(1);

    // Warm switch away and back.
    focused = false;
    view.rerender(
      renderAutoFocus({
        registries,
        enabled: true,
        isPaneFocused: false,
        autoFocusKey: "ws-1:0",
        textInputRef,
      }),
    );
    frames.flushUntilIdle();
    expect(focus).toHaveBeenCalledTimes(1);

    view.rerender(
      renderAutoFocus({
        registries,
        enabled: true,
        isPaneFocused: true,
        autoFocusKey: "ws-1:0",
        textInputRef,
      }),
    );
    frames.flushUntilIdle();
    expect(focus).toHaveBeenCalledTimes(2);

    // Attachment or target key change re-requests auto-focus.
    focused = false;
    view.rerender(
      renderAutoFocus({
        registries,
        enabled: true,
        isPaneFocused: true,
        autoFocusKey: "ws-1:1",
        textInputRef,
      }),
    );
    frames.flushUntilIdle();
    expect(focus).toHaveBeenCalledTimes(3);
  });

  it("never calls focus on platforms with a software keyboard", () => {
    state.hasSoftwareKeyboard = true;
    const focus = vi.fn();
    const textInputRef: FocusableInputRef = {
      current: { focus, isFocused: () => false },
    };

    render(
      renderAutoFocus({
        registries,
        enabled: true,
        isPaneFocused: true,
        autoFocusKey: "ws-1:0",
        textInputRef,
      }),
    );

    frames.flushUntilIdle();
    expect(focus).not.toHaveBeenCalled();
    expect(frames.pendingCount()).toBe(0);
  });

  it("does not focus or schedule retries when a focus-managing overlay is open at mount", () => {
    state.overlayOpen = true;
    const focus = vi.fn();
    const textInputRef: FocusableInputRef = {
      current: { focus, isFocused: () => false },
    };

    render(
      renderAutoFocus({
        registries,
        enabled: true,
        isPaneFocused: true,
        autoFocusKey: "ws-1:0",
        textInputRef,
      }),
    );

    frames.flushUntilIdle();
    expect(focus).not.toHaveBeenCalled();
    expect(frames.pendingCount()).toBe(0);
  });

  it("aborts cleanly when a focus-managing overlay opens mid-retry", () => {
    const focus = vi.fn();
    const textInputRef: FocusableInputRef = {
      current: { focus, isFocused: () => false },
    };

    render(
      renderAutoFocus({
        registries,
        enabled: true,
        isPaneFocused: true,
        autoFocusKey: "ws-1:0",
        textInputRef,
      }),
    );

    // First attempt runs before the overlay opens, but native focus has not settled yet.
    frames.flushFrames(1);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(frames.pendingCount()).toBeGreaterThan(0);

    // Overlay opens before the retry tick fires.
    state.overlayOpen = true;
    frames.flushUntilIdle();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(frames.pendingCount()).toBe(0);
  });
});
