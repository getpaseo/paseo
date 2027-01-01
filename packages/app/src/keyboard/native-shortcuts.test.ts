import type { ClaimedShortcut, HardwareTerminalKey } from "./internal/sources/hardware";
import { describe, expect, it } from "vitest";
import { createRecordingCoreRegistries } from "@/core-actions/testing";
import type { ShortcutOverrides } from "./shortcut-override-store";
import { createKeyboardPipeline } from "./internal/pipeline";
import { createOverlayRegistry } from "./internal/overlays";
import { nativeKeyboardInput } from "./internal/sources/contract";

function effectiveBindings(overrides: ShortcutOverrides = {}) {
  return createRecordingCoreRegistries(overrides).keybindings.getBindings();
}

/** The real binding table behind a pipeline, recording each action that runs. */
function createCorePipeline({
  isMac = true,
  overrides = {},
  overlays = createOverlayRegistry(),
}: {
  isMac?: boolean;
  overrides?: ShortcutOverrides;
  overlays?: ReturnType<typeof createOverlayRegistry>;
} = {}) {
  const core = createRecordingCoreRegistries(overrides);
  const pipeline = createKeyboardPipeline({
    getContext: () => ({ isMac, usesDesktopBindings: true, commandCenterOpen: false }),
    keybindings: core.keybindings,
    isCapturing: () => false,
    overlays,
  });
  return { pipeline, ran: core.ran, ranIds: core.ranIds };
}

function keyboardEvent(key: string, code: string, isMac = true) {
  return {
    key,
    code,
    altKey: false,
    ctrlKey: !isMac,
    metaKey: isMac,
    shiftKey: false,
    repeat: false,
    preventDefault() {},
    stopPropagation() {},
  };
}

const ctrlL: HardwareTerminalKey = { key: "l", ctrl: true, alt: false, meta: false };

describe("shared keyboard source pipeline", () => {
  it.each([true, false])("resolves hardware input and user rebinds with mac=%s", (isMac) => {
    const { pipeline, ranIds } = createCorePipeline({
      isMac,
      overrides: { "command-center-toggle-cmd-k-mac": "Cmd+J" },
    });
    pipeline.keyDown(nativeKeyboardInput(keyboardEvent("k", "KeyK", isMac), "message-input"));
    expect(ranIds()).toEqual(isMac ? [] : ["paseo.command-center.toggle"]);
    pipeline.keyDown(nativeKeyboardInput(keyboardEvent("j", "KeyJ", isMac), "message-input"));
    expect(ranIds()).toEqual(
      isMac
        ? ["paseo.command-center.toggle"]
        : ["paseo.command-center.toggle", "paseo.workspace.terminal.new"],
    );
    pipeline.dispose();
  });
});

describe("overlay and focus precedence in the source pipeline", () => {
  it("dismisses an overlay without interrupting, then interrupts only the composer", () => {
    const registry = createOverlayRegistry();
    const { pipeline, ranIds } = createCorePipeline({ overlays: registry });
    let dismissals = 0;
    const remove = registry.register({
      manageFocus: true,
      getLayer: () => 20,
      getKeys: () => ["Escape"],
      onKeyDown: (event) => {
        if (event.key !== "Escape") return false;
        dismissals++;
        return true;
      },
    });
    const escape = { ...keyboardEvent("Escape", "Escape"), metaKey: false };
    pipeline.keyDown(nativeKeyboardInput(escape, "message-input"));
    expect(dismissals).toBe(1);
    expect(ranIds()).toEqual([]);
    remove();
    pipeline.keyDown(nativeKeyboardInput(escape, "terminal"));
    expect(ranIds()).toEqual([]);
    pipeline.keyDown(nativeKeyboardInput(escape, "message-input"));
    expect(ranIds()).toEqual(["paseo.agent.interrupt"]);
    pipeline.dispose();
  });

  it("does not turn IME confirmation into overlay selection", () => {
    const registry = createOverlayRegistry();
    let selections = 0;
    const remove = registry.register({
      manageFocus: true,
      getLayer: () => 20,
      getKeys: () => ["Enter"],
      onKeyDown: () => {
        selections++;
        return true;
      },
    });
    const { pipeline } = createCorePipeline({ overlays: registry });
    pipeline.keyDown(
      nativeKeyboardInput(
        { ...keyboardEvent("Enter", "Enter"), metaKey: false, isComposing: true },
        "message-input",
      ),
    );
    expect(selections).toBe(0);
    remove();
    pipeline.dispose();
  });

  it.each([true, false])(
    "uses hardware conventions for workspace index jumps with mac=%s",
    (isMac) => {
      const { pipeline, ran } = createCorePipeline({ isMac });
      pipeline.keyDown(nativeKeyboardInput(keyboardEvent("3", "Digit3", isMac), "message-input"));
      expect(ran).toEqual([{ actionId: "paseo.workspace.navigate.index", index: 3 }]);
      pipeline.dispose();
    },
  );
});

describe("hardware source adapter", () => {
  it.each([true, false])(
    "delivers hardware down/up and declared focus with mac=%s",
    async (isMac) => {
      const { createHardwareKeyboardSource } = await import("./internal/sources/native");
      const { focusSurfaces } = await import("./internal/focus-surfaces");
      const releases: string[] = [];
      const events = new Set<
        (event: import("./internal/sources/hardware").HardwareKeyboardEvent) => void
      >();
      const releaseFocus = focusSurfaces.declare("message-input");
      const { pipeline, ranIds } = createCorePipeline({ isMac });
      const detach = createHardwareKeyboardSource({
        claimPolicy: "typing-keys",
        subscribe(handler) {
          events.add(handler);
          return () => {
            events.delete(handler);
          };
        },
        setOverlayKeys() {},
        setClaimedShortcuts() {},
      }).attach({
        keyDown: pipeline.keyDown,
        keyUp: (event) => releases.push(event.key),
        blur() {},
        commandCenterOpen: () => false,
        subscribeCommandCenter: () => () => {},
        activeScopes: () => [],
        subscribeScopes: () => () => {},
      });
      const down = {
        ...keyboardEvent("k", "KeyK", isMac),
        isComposing: false,
        phase: "down" as const,
      };
      for (const listener of events) listener(down);
      for (const listener of events) listener({ ...down, phase: "up" });
      expect(ranIds()).toEqual(["paseo.command-center.toggle"]);
      expect(releases).toEqual(["k"]);
      detach();
      releaseFocus();
      pipeline.dispose();
      expect(events.size).toBe(0);
    },
  );

  it("claims the Shift and Option shortcuts a focused text control would otherwise type", async () => {
    const { createHardwareKeyboardSource } = await import("./internal/sources/native");
    const { focusSurfaces } = await import("./internal/focus-surfaces");
    let claimed: string[] = [];
    const source = createHardwareKeyboardSource({
      claimPolicy: "typing-keys",
      subscribe: () => () => {},
      setOverlayKeys() {},
      setClaimedShortcuts(shortcuts) {
        claimed = shortcuts
          .map(({ code, shift, alt }) => [alt && "Alt", shift && "Shift", code])
          .map((parts) => parts.filter(Boolean).join("+"))
          .sort();
      },
    });
    source.publishPolicy({
      bindings: effectiveBindings({}),
      isMac: true,
      usesDesktopBindings: true,
      enabled: true,
    });
    let commandCenterOpen = false;
    const commandCenterListeners = new Set<() => void>();
    const detach = source.attach({
      keyDown() {},
      keyUp() {},
      blur() {},
      commandCenterOpen: () => commandCenterOpen,
      subscribeCommandCenter(listener) {
        commandCenterListeners.add(listener);
        return () => commandCenterListeners.delete(listener);
      },
      activeScopes: () => [],
      subscribeScopes: () => () => {},
    });
    const setCommandCenterOpen = (open: boolean) => {
      commandCenterOpen = open;
      for (const listener of commandCenterListeners) listener();
    };
    // iPad tab switching uses Cmd+Shift+[ / ], which no text control types.
    expect(claimed).toEqual([]);

    const releaseComposer = focusSurfaces.declare("message-input");
    expect(claimed).toEqual(["Shift+Tab"]);
    setCommandCenterOpen(true);
    expect(claimed).toEqual([]);
    setCommandCenterOpen(false);
    expect(claimed).toEqual(["Shift+Tab"]);
    releaseComposer();
    expect(claimed).toEqual([]);

    source.publishPolicy({
      bindings: effectiveBindings({ "message-input-mode-cycle-shift-tab": "Alt+M" }),
      isMac: true,
      usesDesktopBindings: true,
      enabled: true,
    });
    const releaseRebound = focusSurfaces.declare("message-input");
    expect(claimed).toEqual(["Alt+KeyM"]);
    releaseRebound();

    // A chord's later step is only a shortcut while the chord is in progress;
    // claiming it always would stop the composer typing a capital A.
    source.publishPolicy({
      bindings: effectiveBindings({ "message-input-mode-cycle-shift-tab": "Mod+J Shift+A" }),
      isMac: true,
      usesDesktopBindings: true,
      enabled: true,
    });
    const releaseChord = focusSurfaces.declare("message-input");
    expect(claimed).toEqual([]);
    releaseChord();

    const releaseFinal = focusSurfaces.declare("message-input");
    source.publishPolicy({
      bindings: effectiveBindings({}),
      isMac: true,
      usesDesktopBindings: true,
      enabled: false,
    });
    expect(claimed).toEqual([]);
    source.publishPolicy({
      bindings: effectiveBindings({}),
      isMac: true,
      usesDesktopBindings: true,
      enabled: true,
    });
    expect(claimed).toEqual(["Shift+Tab"]);
    detach();
    expect(claimed).toEqual([]);
    releaseFinal();
  });

  it("forwards native blur events and unsubscribes on detach", async () => {
    const { createHardwareKeyboardSource } = await import("./internal/sources/native");
    const blurListeners = new Set<() => void>();
    let blurCalls = 0;
    const detach = createHardwareKeyboardSource({
      claimPolicy: "typing-keys",
      subscribe: () => () => {},
      subscribeBlur(listener) {
        blurListeners.add(listener);
        return () => {
          blurListeners.delete(listener);
        };
      },
      setOverlayKeys() {},
      setClaimedShortcuts() {},
    }).attach({
      keyDown() {},
      keyUp() {},
      blur() {
        blurCalls += 1;
      },
      commandCenterOpen: () => false,
      subscribeCommandCenter: () => () => {},
      activeScopes: () => [],
      subscribeScopes: () => () => {},
    });
    for (const listener of blurListeners) listener();
    expect(blurCalls).toBe(1);
    detach();
    expect(blurListeners.size).toBe(0);
  });

  it("claims a pending chord's next key, even unmodified, only while the chord waits", async () => {
    const { createHardwareKeyboardSource } = await import("./internal/sources/native");
    const { focusSurfaces } = await import("./internal/focus-surfaces");
    let claimed: string[] = [];
    const source = createHardwareKeyboardSource({
      claimPolicy: "typing-keys",
      subscribe: () => () => {},
      setOverlayKeys() {},
      setClaimedShortcuts(shortcuts) {
        claimed = shortcuts.map(({ code, shift, alt }) =>
          [alt && "Alt", shift && "Shift", code].filter(Boolean).join("+"),
        );
      },
    });
    const bindings = effectiveBindings({ "message-input-mode-cycle-shift-tab": "Mod+J A" });
    const chordId = "message-input-mode-cycle-shift-tab";
    const publish = (step: number) =>
      source.publishPolicy({
        bindings,
        chordState: { step, candidateIds: step > 0 ? [chordId] : [] },
        isMac: true,
        usesDesktopBindings: true,
        enabled: true,
      });
    const releaseComposer = focusSurfaces.declare("message-input");
    const detach = source.attach({
      keyDown() {},
      keyUp() {},
      blur() {},
      commandCenterOpen: () => false,
      subscribeCommandCenter: () => () => {},
      activeScopes: () => [],
      subscribeScopes: () => () => {},
    });

    publish(0);
    expect(claimed).toEqual([]);
    publish(1);
    expect(claimed).toEqual(["KeyA"]);
    publish(0);
    expect(claimed).toEqual([]);

    detach();
    releaseComposer();
  });

  it("claims the next key of a chord only while its named scope is visible", async () => {
    const { createHardwareKeyboardSource } = await import("./internal/sources/native");
    let claimed: string[] = [];
    const source = createHardwareKeyboardSource({
      claimPolicy: "typing-keys",
      subscribe: () => () => {},
      setOverlayKeys() {},
      setClaimedShortcuts(shortcuts) {
        claimed = shortcuts.map(({ code }) => code);
      },
    });
    const core = createRecordingCoreRegistries();
    core.actions.registerAction({ id: "inbox.list.archive", title: "Archive", run() {} });
    core.keybindings.registerBinding({
      id: "inbox-archive",
      owner: "inbox",
      actionId: "inbox.list.archive",
      combo: "Mod+J K",
      when: { scope: "inbox.list" },
    });
    core.keybindings.registerBinding({
      id: "inbox-previous",
      owner: "inbox",
      actionId: "inbox.list.archive",
      combo: "Alt+ArrowLeft",
      when: { scope: "inbox.list" },
    });
    const publish = () =>
      source.publishPolicy({
        bindings: core.keybindings.getBindings(),
        chordState: core.keybindings.getChordState(),
        isMac: true,
        usesDesktopBindings: true,
        enabled: true,
      });
    const list = core.scopes.activate("inbox.list");
    const detach = source.attach({
      keyDown() {},
      keyUp() {},
      blur() {},
      commandCenterOpen: () => false,
      subscribeCommandCenter: () => () => {},
      activeScopes: () => core.scopes.getActiveScopes(),
      subscribeScopes: (listener) => core.scopes.subscribe(listener),
    });

    publish();
    // A first key stays with the text field: a scoped binding never claims it.
    expect(claimed).toEqual([]);

    const result = core.keybindings.dispatchKeyDown(keyboardEvent("j", "KeyJ"), {
      isMac: true,
      usesDesktopBindings: true,
      commandCenterOpen: false,
      focusScope: "editable",
    });
    expect(result.chordPending).toBe(true);
    publish();
    expect(claimed).toEqual(["KeyK"]);
    // Command Center covers the list, so K goes to its search field.
    const commandCenter = core.scopes.activate("paseo.command-center", { covers: true });
    expect(claimed).toEqual([]);
    commandCenter.release();
    expect(claimed).toEqual(["KeyK"]);

    detach();
    list.release();
    core.keybindings.dispose();
  });

  it("claims an intermediate chord step even when the action passes its final key through", async () => {
    const { createHardwareKeyboardSource } = await import("./internal/sources/native");
    const { focusSurfaces } = await import("./internal/focus-surfaces");
    let claimed: string[] = [];
    const source = createHardwareKeyboardSource({
      claimPolicy: "typing-keys",
      subscribe: () => () => {},
      setOverlayKeys() {},
      setClaimedShortcuts(shortcuts) {
        claimed = shortcuts.map(({ code }) => code);
      },
    });
    // Interrupt agent lets its key through to the composer (`preventDefault: false`).
    const bindings = effectiveBindings({ "agent-interrupt": "Mod+J Enter K" });
    const publish = (step: number) =>
      source.publishPolicy({
        bindings,
        chordState: { step, candidateIds: ["agent-interrupt"] },
        isMac: true,
        usesDesktopBindings: true,
        enabled: true,
      });
    const releaseComposer = focusSurfaces.declare("message-input");
    const detach = source.attach({
      keyDown() {},
      keyUp() {},
      blur() {},
      commandCenterOpen: () => false,
      subscribeCommandCenter: () => () => {},
      activeScopes: () => [],
      subscribeScopes: () => () => {},
    });

    publish(1);
    expect(claimed).toEqual(["Enter"]);
    publish(2);
    expect(claimed).toEqual([]);

    detach();
    releaseComposer();
  });

  it("takes terminal keys on iOS only until the terminal releases them", async () => {
    const { claimIosTerminalKeys } = await import("./internal/sources/ios-claims");
    let claimed = false;
    const listeners = new Set<(event: HardwareTerminalKey) => void>();
    const pressCtrlL = () => {
      if (!claimed) return;
      for (const listener of listeners) listener(ctrlL);
    };
    const received: HardwareTerminalKey[] = [];

    const release = claimIosTerminalKeys(
      {
        setTerminalKeysClaimed(next) {
          claimed = next;
        },
        addListener(_event, handler) {
          listeners.add(handler);
          return { remove: () => listeners.delete(handler) };
        },
      },
      (event) => received.push(event),
    );
    pressCtrlL();
    expect(received).toEqual([ctrlL]);

    release();
    expect(claimed).toBe(false);
    expect(listeners.size).toBe(0);
  });

  async function iosTerminalClaims(overrides: ShortcutOverrides = {}): Promise<ClaimedShortcut[]> {
    const { createHardwareKeyboardSource } = await import("./internal/sources/native");
    const { createIosHardwareClaimBridge } = await import("./internal/sources/ios-claims");
    const { focusSurfaces } = await import("./internal/focus-surfaces");
    let claimed: readonly ClaimedShortcut[] = [];
    const bridge = createIosHardwareClaimBridge({
      setOverlayKeys() {},
      setClaimedShortcuts(shortcuts) {
        claimed = shortcuts;
      },
    });
    const source = createHardwareKeyboardSource({
      claimPolicy: "typing-and-terminal-keys",
      subscribe: () => () => {},
      setOverlayKeys: bridge.setOverlayKeys,
      setClaimedShortcuts: bridge.setClaimedShortcuts,
    });
    const releaseTerminal = focusSurfaces.declare("terminal");
    const detach = source.attach({
      keyDown() {},
      keyUp() {},
      blur() {},
      commandCenterOpen: () => false,
      subscribeCommandCenter: () => () => {},
      activeScopes: () => [],
      subscribeScopes: () => () => {},
    });
    source.publishPolicy({
      bindings: effectiveBindings(overrides),
      chordState: { step: 0, candidateIds: [] },
      isMac: true,
      usesDesktopBindings: true,
      enabled: true,
    });
    const terminalClaims = [...claimed];
    detach();
    releaseTerminal();
    return terminalClaims;
  }

  it("leaves every key the iOS terminal needs unclaimed by default shortcuts", async () => {
    const isTerminalKey = ({ code, shift, alt, ctrl, meta }: ClaimedShortcut) => {
      if (shift) return false;
      if (ctrl) return /^(Key[A-Z]|Bracket(Left|Right)|Backslash|Slash)$/.test(code);
      return (alt || meta) && ["ArrowLeft", "ArrowRight", "Backspace"].includes(code);
    };
    const claims = await iosTerminalClaims();
    expect(claims).not.toEqual([]);
    expect(claims.filter(isTerminalKey)).toEqual([]);
  });

  it.each([
    { combo: "Cmd+ArrowLeft", claim: { code: "ArrowLeft", shift: false, alt: false, meta: true } },
    { combo: "Ctrl+]", claim: { code: "BracketRight", shift: false, alt: false, ctrl: true } },
    { combo: "Ctrl+Enter", claim: { code: "Enter", shift: false, alt: false, ctrl: true } },
  ])(
    "takes a shortcut the user moved to $combo from the iOS terminal",
    async ({ combo, claim }) => {
      const claims = await iosTerminalClaims({ "sidebar-toggle-left-mac-cmd-b": combo });
      expect(claims).toContainEqual(claim);
    },
  );

  it("routes a pending chord's plain Enter to iOS overlay keys and leaves the shared source unchanged", async () => {
    const { createHardwareKeyboardSource } = await import("./internal/sources/native");
    const { createIosHardwareClaimBridge } = await import("./internal/sources/ios-claims");
    const { focusSurfaces } = await import("./internal/focus-surfaces");
    const { overlays } = await import("./internal/overlays");
    const bindings = effectiveBindings({
      "message-input-mode-cycle-shift-tab": "Mod+J Enter",
    });
    const chordId = "message-input-mode-cycle-shift-tab";
    const policy = (step: number) => ({
      bindings,
      chordState: { step, candidateIds: step > 0 ? [chordId] : [] },
      isMac: true,
      usesDesktopBindings: true,
      enabled: true,
    });
    const handlers = {
      keyDown() {},
      keyUp() {},
      blur() {},
      commandCenterOpen: () => false,
      subscribeCommandCenter: () => () => {},
      activeScopes: () => [],
      subscribeScopes: () => () => {},
    };
    const releaseComposer = focusSurfaces.declare("message-input");

    // The shared source stays platform-agnostic: Enter is a claimed shortcut,
    // so Android never sees it among its overlay keys.
    let sharedOverlayKeys: readonly string[] = [];
    let sharedClaims: readonly { code: string }[] = [];
    const shared = createHardwareKeyboardSource({
      claimPolicy: "typing-keys",
      subscribe: () => () => {},
      setOverlayKeys(keys) {
        sharedOverlayKeys = keys;
      },
      setClaimedShortcuts(shortcuts) {
        sharedClaims = shortcuts;
      },
    });
    const detachShared = shared.attach(handlers);
    shared.publishPolicy(policy(1));
    expect(sharedClaims).toEqual([{ code: "Enter", shift: false, alt: false }]);
    expect(sharedOverlayKeys).toEqual([]);
    detachShared();

    // iOS moves plain Enter into overlay keys, where the native module
    // suppresses composer Return, and sends each change once.
    const iosOverlayKeys: string[][] = [];
    const iosClaims: string[][] = [];
    const bridge = createIosHardwareClaimBridge({
      setOverlayKeys(keys) {
        iosOverlayKeys.push([...keys]);
      },
      setClaimedShortcuts(shortcuts) {
        iosClaims.push(shortcuts.map((shortcut) => shortcut.code));
      },
    });
    const ios = createHardwareKeyboardSource({
      claimPolicy: "typing-keys",
      subscribe: () => () => {},
      setOverlayKeys: bridge.setOverlayKeys,
      setClaimedShortcuts: bridge.setClaimedShortcuts,
    });
    const detachIos = ios.attach(handlers);
    ios.publishPolicy(policy(0));
    expect(iosOverlayKeys).toEqual([[]]);
    expect(iosClaims).toEqual([[]]);

    ios.publishPolicy(policy(1));
    expect(iosOverlayKeys).toEqual([[], ["Enter"]]);
    expect(iosClaims).toEqual([[]]);
    ios.publishPolicy(policy(0));
    expect(iosOverlayKeys).toEqual([[], ["Enter"], []]);

    // An overlay that already holds Enter keeps it after the chord ends.
    const releaseOverlay = overlays.register({
      manageFocus: true,
      getLayer: () => 20,
      getKeys: () => ["Enter"],
      onKeyDown: () => false,
    });
    expect(iosOverlayKeys).toEqual([[], ["Enter"], [], ["Enter"]]);
    ios.publishPolicy(policy(1));
    ios.publishPolicy(policy(0));
    expect(iosOverlayKeys).toHaveLength(4);
    releaseOverlay();
    expect(iosOverlayKeys).toEqual([[], ["Enter"], [], ["Enter"], []]);

    detachIos();
    releaseComposer();
  });
});

function modifierKey(
  key: string,
  code: string,
  flags: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean } = {},
) {
  return { key, code, shiftKey: false, metaKey: false, ctrlKey: false, ...flags };
}

describe("held modifier tracking", () => {
  it("tracks left/right Shift holds, self-heals on non-shifted keys, and resets on blur", async () => {
    const { createHeldModifierTracker } = await import("./internal/press-modifiers");
    const tracker = createHeldModifierTracker();
    expect(tracker.isDown("Shift")).toBe(false);

    tracker.handleKeyDown(modifierKey("Shift", "ShiftLeft", { shiftKey: true }));
    expect(tracker.isDown("Shift")).toBe(true);

    tracker.handleKeyDown(modifierKey("Shift", "ShiftRight", { shiftKey: true }));
    tracker.handleKeyUp(modifierKey("Shift", "ShiftLeft", { shiftKey: true }));
    expect(tracker.isDown("Shift")).toBe(true);

    tracker.handleKeyUp(modifierKey("Shift", "ShiftRight"));
    expect(tracker.isDown("Shift")).toBe(false);

    // Self-heals if a Shift key-up was swallowed by the OS.
    tracker.handleKeyDown(modifierKey("Shift", "ShiftLeft", { shiftKey: true }));
    expect(tracker.isDown("Shift")).toBe(true);
    tracker.handleKeyDown(modifierKey("a", "KeyA"));
    expect(tracker.isDown("Shift")).toBe(false);

    // Clears on blur / backgrounding.
    tracker.handleKeyDown(modifierKey("Shift", "ShiftLeft", { shiftKey: true }));
    expect(tracker.isDown("Shift")).toBe(true);
    tracker.reset();
    expect(tracker.isDown("Shift")).toBe(false);
  });

  it("tracks Cmd and Ctrl holds independently of Shift", async () => {
    const { createHeldModifierTracker } = await import("./internal/press-modifiers");
    const tracker = createHeldModifierTracker();

    tracker.handleKeyDown(modifierKey("Meta", "MetaLeft", { metaKey: true }));
    tracker.handleKeyDown(modifierKey("Shift", "ShiftLeft", { metaKey: true, shiftKey: true }));
    expect([tracker.isDown("Meta"), tracker.isDown("Shift"), tracker.isDown("Control")]).toEqual([
      true,
      true,
      false,
    ]);

    tracker.handleKeyUp(modifierKey("Shift", "ShiftLeft", { metaKey: true }));
    expect([tracker.isDown("Meta"), tracker.isDown("Shift")]).toEqual([true, false]);

    // A key reported without the Meta flag means its key-up was swallowed.
    tracker.handleKeyDown(modifierKey("a", "KeyA"));
    expect(tracker.isDown("Meta")).toBe(false);

    tracker.handleKeyDown(modifierKey("Control", "ControlRight", { ctrlKey: true }));
    expect(tracker.isDown("Control")).toBe(true);
    tracker.handleKeyUp(modifierKey("Control", "ControlRight"));
    expect(tracker.isDown("Control")).toBe(false);
  });
});

describe("press modifiers", () => {
  it("reads Shift and the platform primary modifier from a pointer press", async () => {
    const { createHeldModifierTracker, readPressModifiers } =
      await import("./internal/press-modifiers");
    const held = createHeldModifierTracker();
    const mac = { isMac: true, held };
    const other = { isMac: false, held };

    expect(readPressModifiers({ shiftKey: true }, mac)).toEqual({ shift: true, mod: false });
    expect(readPressModifiers({ nativeEvent: { shiftKey: true } }, other)).toEqual({
      shift: true,
      mod: false,
    });
    expect(readPressModifiers({ metaKey: true }, mac)).toEqual({ shift: false, mod: true });
    expect(readPressModifiers({ ctrlKey: true }, other)).toEqual({ shift: false, mod: true });
    // Ctrl+click is the secondary click on macOS, and Windows/Linux have no Cmd.
    expect(readPressModifiers({ ctrlKey: true }, mac)).toEqual({ shift: false, mod: false });
    expect(readPressModifiers({ metaKey: true }, other)).toEqual({ shift: false, mod: false });
    expect(readPressModifiers(null, mac)).toEqual({ shift: false, mod: false });
  });

  it("tells a mouse press-in from a touch or keyboard press-in", async () => {
    const { isMousePress } = await import("./internal/press-modifiers");
    // react-native-web reports the DOM event type; GPUI reports no type for its left-button touch.
    expect(isMousePress({ nativeEvent: { type: "mousedown" } })).toBe(true);
    expect(isMousePress({ nativeEvent: { pageX: 4, pageY: 8 } })).toBe(true);
    expect(isMousePress({ nativeEvent: { type: "touchstart" } })).toBe(false);
    expect(isMousePress({ nativeEvent: { type: "mousedown", pointerType: "touch" } })).toBe(false);
    expect(isMousePress({ nativeEvent: { type: "keydown" } })).toBe(false);
    expect(isMousePress(null)).toBe(false);
  });

  it("falls back to held hardware keys when a native press omits modifiers", async () => {
    const { createHeldModifierTracker, readPressModifiers } =
      await import("./internal/press-modifiers");
    const held = createHeldModifierTracker();
    const responderEvent = { nativeEvent: { locationX: 12, locationY: 8 } };

    held.handleKeyDown(modifierKey("Meta", "MetaLeft", { metaKey: true }));
    expect(readPressModifiers(responderEvent, { isMac: true, held })).toEqual({
      shift: false,
      mod: true,
    });
    expect(readPressModifiers(responderEvent, { isMac: false, held })).toEqual({
      shift: false,
      mod: false,
    });

    held.reset();
    held.handleKeyDown(modifierKey("Shift", "ShiftLeft", { shiftKey: true }));
    expect(readPressModifiers(responderEvent, { isMac: true, held })).toEqual({
      shift: true,
      mod: false,
    });
  });

  it("trusts explicit boolean flags on non-touch pointer events over stale held keys", async () => {
    const { createHeldModifierTracker, readPressModifiers } =
      await import("./internal/press-modifiers");
    const held = createHeldModifierTracker();
    // Simulate a missed key-up (e.g. OS overlay or native menu swallowing release).
    held.handleKeyDown(modifierKey("Shift", "ShiftLeft", { shiftKey: true }));
    held.handleKeyDown(modifierKey("Meta", "MetaLeft", { shiftKey: true, metaKey: true }));

    const mouseClick = {
      nativeEvent: { shiftKey: false, metaKey: false, ctrlKey: false, pointerType: "mouse" },
    };
    expect(readPressModifiers(mouseClick, { isMac: true, held })).toEqual({
      shift: false,
      mod: false,
    });

    // Touch-synthesized clicks on web may report false modifier flags while a hardware key is held.
    const touchPointerClick = {
      nativeEvent: { shiftKey: false, metaKey: false, ctrlKey: false, pointerType: "touch" },
    };
    expect(readPressModifiers(touchPointerClick, { isMac: true, held })).toEqual({
      shift: true,
      mod: true,
    });

    const touchCapabilityClick = {
      nativeEvent: {
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        sourceCapabilities: { firesTouchEvents: true },
      },
    };
    expect(readPressModifiers(touchCapabilityClick, { isMac: true, held })).toEqual({
      shift: true,
      mod: true,
    });
  });
});

describe("non-TextInput native focus registration", () => {
  it("reports focused native text editors and keeps terminal shortcuts blocked until released", async () => {
    const { hasRegisteredFocusedTextInput, registerFocusedTextInput } =
      await import("./internal/native-focused-input");
    const { createKeyboardFocusScope } = await import("./internal/focus-surfaces");

    expect(hasRegisteredFocusedTextInput()).toBe(false);
    const scope = createKeyboardFocusScope(hasRegisteredFocusedTextInput);
    expect(scope.resolve(false)).toBe("other");

    const releaseFirst = registerFocusedTextInput();
    expect(hasRegisteredFocusedTextInput()).toBe(true);
    expect(scope.resolve(false)).toBe("editable");

    // Overlapping focus from a second terminal must survive the first terminal blurring.
    const releaseSecond = registerFocusedTextInput();
    releaseFirst();
    expect(hasRegisteredFocusedTextInput()).toBe(true);

    // Declaring the terminal focus surface narrows the scope to "terminal".
    const releaseSurface = scope.declare("terminal");
    expect(scope.resolve(false)).toBe("terminal");

    releaseSurface();
    releaseSecond();
    expect(hasRegisteredFocusedTextInput()).toBe(false);
    expect(scope.resolve(false)).toBe("other");
  });
});
