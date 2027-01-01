import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  ActionRegistryProvider,
  createActionRegistry,
  createActionScopeStore,
  useActionHandler,
} from "@/actions";
import type { DesktopHostBridge } from "@/desktop/host";
import {
  type BrowserKeyboardPolicy,
  createKeybindingRegistry,
  KeybindingRegistryProvider,
} from "./index";
import { useKeyboardShortcuts } from "./use-shortcuts";

const CHORD_ACTION = "demo.chord.run";
const UNRELATED_ACTION = "demo.unrelated.run";

let chordRuns = 0;

function recordChordRun() {
  chordRuns += 1;
}

function ShortcutHost() {
  useActionHandler(CHORD_ACTION, recordChordRun);
  useKeyboardShortcuts({
    enabled: true,
    isMobile: false,
    badgeModifierKey: null,
    claimKeyDown: () => false,
    keyUp: () => {},
    blur: () => {},
    handled: () => {},
  });
  return null;
}

describe("useKeyboardShortcuts", () => {
  afterEach(() => {
    chordRuns = 0;
    cleanup();
    delete window.paseoDesktop;
  });

  it("keeps a pending chord policy active when unrelated bindings change mid-chord", () => {
    const scopes = createActionScopeStore();
    const actions = createActionRegistry({ scopes });
    actions.registerAction({ id: CHORD_ACTION, title: "Run chord" });
    actions.registerAction({ id: UNRELATED_ACTION, title: "Run unrelated" });
    const keybindings = createKeybindingRegistry({ actions, scopes });
    keybindings.registerBinding({
      id: "demo-chord",
      actionId: CHORD_ACTION,
      combo: "Alt+F12 Alt+F11",
    });

    const publishedPolicies: BrowserKeyboardPolicy[] = [];
    const browserListeners = new Set<(payload: unknown) => void>();
    const desktopHost: DesktopHostBridge = {
      browser: {
        setShortcutPolicy: async (policy) => {
          publishedPolicies.push(policy);
        },
      },
      events: {
        on: (channel, handler) => {
          if (channel === "browser-shortcut-input") {
            browserListeners.add(handler);
            return () => {
              browserListeners.delete(handler);
            };
          }
          return () => {};
        },
      },
    };
    window.paseoDesktop = desktopHost;

    render(
      <ActionRegistryProvider actions={actions} scopes={scopes}>
        <KeybindingRegistryProvider keybindings={keybindings}>
          <ShortcutHost />
        </KeybindingRegistryProvider>
      </ActionRegistryProvider>,
    );

    const emitBrowserKey = (code: string) => {
      for (const listener of browserListeners) {
        listener({
          browserId: "browser-1",
          code,
          key: code,
          alt: true,
          control: false,
          meta: false,
          shift: false,
        });
      }
    };

    act(() => {
      emitBrowserKey("F12");
    });

    expect(keybindings.getChordState().step).toBe(1);
    expect(publishedPolicies.at(-1)?.prefixes.map((prefix) => prefix.code)).toEqual(["F11"]);

    let unregisterUnrelated = () => {};
    act(() => {
      unregisterUnrelated = keybindings.registerBinding({
        id: "demo-unrelated",
        actionId: UNRELATED_ACTION,
        combo: "Alt+F10",
      });
    });

    expect(keybindings.getChordState().step).toBe(1);
    expect(publishedPolicies.at(-1)?.prefixes.map((prefix) => prefix.code)).toEqual(["F11"]);

    act(() => {
      emitBrowserKey("F11");
    });

    expect(chordRuns).toBe(1);
    expect(keybindings.getChordState().step).toBe(0);
    expect(publishedPolicies.at(-1)?.prefixes.map((prefix) => prefix.code)).toEqual(["F12", "F10"]);

    unregisterUnrelated();
    keybindings.dispose();
  });

  it("intercepts both main Enter and NumpadEnter in the DOM for an Enter binding", () => {
    const scopes = createActionScopeStore();
    const actions = createActionRegistry({ scopes });
    const CONFIRM_ACTION = "paseo.message-input.dictation-confirm";
    actions.registerAction({ id: CONFIRM_ACTION, title: "Confirm dictation" });
    const keybindings = createKeybindingRegistry({ actions, scopes });
    keybindings.registerBinding({
      id: "message-input-dictation-confirm-enter",
      actionId: CONFIRM_ACTION,
      combo: "Enter",
      when: {
        commandCenter: false,
        focusScope: ["message-input", "other"],
        scope: "paseo.dictation",
      },
    });
    const scopeActivation = scopes.activate("paseo.dictation");

    let confirmRuns = 0;
    function DictationHost() {
      useActionHandler(CONFIRM_ACTION, () => {
        confirmRuns += 1;
      });
      useKeyboardShortcuts({
        enabled: true,
        isMobile: false,
        badgeModifierKey: null,
        claimKeyDown: () => false,
        keyUp: () => {},
        blur: () => {},
        handled: () => {},
      });
      return <button type="button">Cancel dictation</button>;
    }

    const view = render(
      <ActionRegistryProvider actions={actions} scopes={scopes}>
        <KeybindingRegistryProvider keybindings={keybindings}>
          <DictationHost />
        </KeybindingRegistryProvider>
      </ActionRegistryProvider>,
    );
    const button = view.getByRole("button", { name: "Cancel dictation" });
    button.focus();

    const numpadEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "NumpadEnter",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      button.dispatchEvent(numpadEvent);
    });
    expect(numpadEvent.defaultPrevented).toBe(true);
    expect(confirmRuns).toBe(1);

    const mainEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      button.dispatchEvent(mainEvent);
    });
    expect(mainEvent.defaultPrevented).toBe(true);
    expect(confirmRuns).toBe(2);

    scopeActivation.release();
    keybindings.dispose();
  });
});
