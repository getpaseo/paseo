/**
 * @vitest-environment jsdom
 */
import React from "react";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { RetainedPanel } from "@/components/retained-panel";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { useAutocomplete } from "@/hooks/use-autocomplete";
import { createHardwareKeyboardTestRig } from "@/keyboard/testing";
import type { ComposerInputSnapshot, ComposerKeyPressEvent } from "./input/input";
import { useComposerAutocompleteOverlay } from "./autocomplete-overlay";

const COMMAND_OPTIONS = ["/compact", "/help", "/review"] as const;
const FILE_OPTIONS = ["README.md", "src/index.ts"] as const;

interface HarnessProps {
  enabled?: boolean;
  panelActive?: boolean;
  activeComposer?: boolean;
  isShown?: boolean;
  isInputFocused?: boolean;
  isEditorCovered?: boolean;
  isVisible: boolean;
  options: readonly string[];
  query: string;
  withEscape: boolean;
  snapshot: ComposerInputSnapshot;
  onSelect: (option: string, snapshot?: ComposerInputSnapshot) => void;
  onEscape: () => void;
}

function useAutocompleteOverlayHarness(props: HarnessProps) {
  const autocomplete = useAutocomplete<string, ComposerKeyPressEvent>({
    isVisible: props.isVisible,
    options: props.options,
    query: props.query,
    scope: "srv:agent",
    onSelectOption: (option, event) => props.onSelect(option, event?.input),
    onEscape: props.withEscape ? props.onEscape : undefined,
  });

  useComposerAutocompleteOverlay({
    enabled: props.enabled ?? true,
    isShown: props.isShown ?? true,
    isInputFocused: props.isInputFocused ?? true,
    isEditorCovered: props.isEditorCovered ?? false,
    keys: autocomplete.handledKeys,
    getInputSnapshot: () => props.snapshot,
    onKeyPress: autocomplete.onKeyPress,
  });

  return autocomplete;
}

function renderOverlayHarness(initialProps: HarnessProps) {
  const scopeState = {
    panelActive: initialProps.panelActive ?? true,
    activeComposer: initialProps.activeComposer ?? true,
  };
  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <CoreRegistriesProvider>
      <RetainedPanel active={scopeState.panelActive}>
        <ComposerKeyboardScopeProvider
          isPaneFocused={scopeState.panelActive}
          isActiveComposer={scopeState.activeComposer}
          isCommandCenterTarget={scopeState.activeComposer}
        >
          {children}
        </ComposerKeyboardScopeProvider>
      </RetainedPanel>
    </CoreRegistriesProvider>
  );
  const hook = renderHook((props: HarnessProps) => useAutocompleteOverlayHarness(props), {
    initialProps,
    wrapper: Wrapper,
  });
  return {
    ...hook,
    rerender(next: HarnessProps) {
      scopeState.panelActive = next.panelActive ?? true;
      scopeState.activeComposer = next.activeComposer ?? true;
      hook.rerender(next);
    },
  };
}

describe("useComposerAutocompleteOverlay", () => {
  it("claims and dispatches ArrowUp, ArrowDown, Enter, Tab, and Escape on hardware keyboards", () => {
    const rig = createHardwareKeyboardTestRig();
    const press = (key: string, overrides?: Parameters<typeof rig.press>[1]) => {
      act(() => rig.press(key, overrides));
    };
    const selected: Array<{ option: string; snapshot?: ComposerInputSnapshot }> = [];
    let escaped = 0;

    const initialProps: HarnessProps = {
      isVisible: false,
      options: COMMAND_OPTIONS,
      query: "",
      withEscape: true,
      snapshot: { text: "/", selection: { start: 1, end: 1 } },
      onSelect: (option, snapshot) => selected.push({ option, snapshot }),
      onEscape: () => {
        escaped += 1;
      },
    };

    const { result, rerender, unmount } = renderOverlayHarness(initialProps);

    try {
      // Closed menu claims nothing so normal cursor movement and Return-to-send stay untouched.
      expect(rig.currentIosOverlayKeys()).toEqual([]);

      // Opening leading `/` claims navigation keys + Escape (and claims Enter, suppressing iOS Return submit).
      rerender({ ...initialProps, isVisible: true });
      expect(rig.currentIosOverlayKeys()).toEqual([
        "ArrowUp",
        "ArrowDown",
        "Tab",
        "Enter",
        "Escape",
      ]);

      // Default selection sits at the bottom item (nearest composer); ArrowUp moves up one row.
      expect(result.current.selectedIndex).toBe(2);
      press("ArrowUp");
      expect(result.current.selectedIndex).toBe(1);

      // ArrowDown moves back down to the bottom item.
      press("ArrowDown");
      expect(result.current.selectedIndex).toBe(2);

      // ArrowUp then Enter accepts the highlighted command with the live input snapshot.
      press("ArrowUp");
      expect(result.current.selectedIndex).toBe(1);
      press("Enter");
      expect(selected).toEqual([
        { option: "/help", snapshot: { text: "/", selection: { start: 1, end: 1 } } },
      ]);

      // Tab also accepts the highlighted item (e.g. for `@` file mentions).
      rerender({
        ...initialProps,
        isVisible: true,
        options: FILE_OPTIONS,
        query: "ind",
        withEscape: false,
        snapshot: { text: "open @ind", selection: { start: 9, end: 9 } },
      });
      // Default selection for 2 items is index 1 ("src/index.ts"); ArrowUp moves to index 0 ("README.md").
      press("ArrowUp");
      expect(result.current.selectedIndex).toBe(0);
      press("Tab");
      expect(selected).toHaveLength(2);
      expect(selected[1]).toEqual({
        option: "README.md",
        snapshot: { text: "open @ind", selection: { start: 9, end: 9 } },
      });

      // Escape dismisses leading `/` autocomplete and does not trigger agent interrupt.
      rerender({ ...initialProps, isVisible: true, withEscape: true });
      press("Escape");
      expect(escaped).toBe(1);
      expect(rig.ranIds()).toEqual([]);

      // Closing autocomplete releases all overlay keys so Escape interrupts a running agent again.
      rerender({ ...initialProps, isVisible: false });
      expect(rig.currentIosOverlayKeys()).toEqual([]);
      press("Escape");
      expect(escaped).toBe(1);
      expect(rig.ranIds()).toEqual(["paseo.agent.interrupt"]);
    } finally {
      unmount();
      rig.cleanup();
    }
  });

  it("declines modified keys, preserves IME composition, yields to higher modals, and enforces eligibility guards", () => {
    const rig = createHardwareKeyboardTestRig();
    const press = (key: string, overrides?: Parameters<typeof rig.press>[1]) => {
      act(() => rig.press(key, overrides));
    };
    const selected: string[] = [];
    let escaped = 0;

    const props: HarnessProps = {
      enabled: true,
      panelActive: true,
      activeComposer: true,
      isShown: true,
      isInputFocused: true,
      isEditorCovered: false,
      isVisible: true,
      options: COMMAND_OPTIONS,
      query: "",
      withEscape: true,
      snapshot: { text: "/", selection: { start: 1, end: 1 } },
      onSelect: (option) => selected.push(option),
      onEscape: () => {
        escaped += 1;
      },
    };

    const { result, rerender, unmount } = renderOverlayHarness(props);

    try {
      const initialIndex = result.current.selectedIndex;

      // IME composition events must pass through untouched.
      press("ArrowUp", { isComposing: true });
      press("Enter", { isComposing: true });
      press("Process");
      expect(result.current.selectedIndex).toBe(initialIndex);
      expect(selected).toEqual([]);

      // Modified keys are declined by the native handler so shortcuts and editing chords fall through.
      press("Tab", { shiftKey: true });
      press("Enter", { shiftKey: true });
      press("Enter", { ctrlKey: true });
      press("Enter", { metaKey: true });
      press("ArrowUp", { metaKey: true });
      press("ArrowDown", { altKey: true });
      expect(result.current.selectedIndex).toBe(initialIndex);
      expect(selected).toEqual([]);
      expect(rig.ranIds()).toEqual(["paseo.message-input.mode-cycle"]);

      // A higher focus-managing modal (layer 20) takes ownership and hides autocomplete's keys.
      const modalKeys: string[] = [];
      const removeModal = rig.registerModal({
        layer: 20,
        keys: ["Escape", "Enter"],
        onKeyDown: (event) => {
          modalKeys.push(event.key);
          return event.key === "Escape" || event.key === "Enter";
        },
      });
      expect(rig.currentIosOverlayKeys()).toEqual(["Escape", "Enter"]);
      press("Enter");
      press("Escape");
      expect(modalKeys).toEqual(["Enter", "Escape"]);
      expect(selected).toEqual([]);
      expect(escaped).toBe(0);

      // Closing the modal restores autocomplete's keys.
      removeModal();
      expect(rig.currentIosOverlayKeys()).toEqual([
        "ArrowUp",
        "ArrowDown",
        "Tab",
        "Enter",
        "Escape",
      ]);

      // Each eligibility guard releases keys independently when violated.
      for (const override of [
        { enabled: false },
        { isShown: false },
        { panelActive: false },
        { activeComposer: false },
        { isInputFocused: false },
        { isEditorCovered: true },
      ]) {
        rerender({ ...props, ...override });
        expect(rig.currentIosOverlayKeys()).toEqual([]);
        press("Enter");
        expect(selected).toEqual([]);
        rerender(props);
        expect(rig.currentIosOverlayKeys()).toEqual([
          "ArrowUp",
          "ArrowDown",
          "Tab",
          "Enter",
          "Escape",
        ]);
      }
    } finally {
      unmount();
      rig.cleanup();
    }
  });
});
