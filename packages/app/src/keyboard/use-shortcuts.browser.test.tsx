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

const CHORD_ACTION = "plugin-demo/chord.run";
const UNRELATED_ACTION = "plugin-demo/unrelated.run";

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
});
