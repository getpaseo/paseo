import { useGlobalOverlayLayer } from "./overlay-root";
import { useOverlayRegistration } from "@/keyboard";
import React, { useCallback, useEffect, useRef, type RefCallback } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasOpenDomPopover, keyBelongsToDomPopover } from "@/keyboard/internal/dom-popover";
import { createRegistriesRoot } from "@/core-actions/testing";
import {
  ActionRegistryProvider,
  ActionScope,
  createActionRegistry,
  createActionScopeStore,
  useActionHandler,
} from "@/actions";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function OverlayHarness({ active, showScope }: { active: boolean; showScope: boolean }) {
  const setScope = useOverlayRegistration({
    keys: ["Escape"],
    active,
    layer: 20,
    onKeyDown: () => false,
  });
  return showScope ? (
    <div data-testid="scope" ref={setScope.ref as RefCallback<HTMLDivElement>} tabIndex={-1}>
      <input data-testid="overlay-input" />
    </div>
  ) : null;
}

function InnerOverlay({
  active,
  restoreFocusRef,
}: {
  active: boolean;
  restoreFocusRef?: React.RefObject<unknown>;
}) {
  const setScope = useOverlayRegistration({
    keys: ["Escape"],
    active,
    layer: 20,
    onKeyDown: () => false,
    restoreFocusRef,
  });
  return active ? (
    <div ref={setScope.ref as RefCallback<HTMLDivElement>} tabIndex={-1}>
      <input data-testid="overlay-search" />
    </div>
  ) : null;
}

function TextareaOverlayHarness({
  open,
  mountOverlay = true,
  useExplicitRestoreRef,
  events,
  selections,
}: {
  open: boolean;
  mountOverlay?: boolean;
  useExplicitRestoreRef: boolean;
  events: string[];
  selections: number[];
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const focusHandleRef = useRef<{ focus: () => void }>({
    focus: () => textareaRef.current?.focus(),
  });
  const handleFocus = useCallback(() => {
    events.push("focus");
  }, [events]);
  const handleBlur = useCallback(() => {
    events.push("blur");
  }, [events]);
  const handleSelect = useCallback(
    (event: React.SyntheticEvent<HTMLTextAreaElement>) => {
      selections.push(event.currentTarget.selectionStart);
    },
    [selections],
  );
  return (
    <div>
      <textarea
        ref={textareaRef}
        data-testid="restored-textarea"
        onFocus={handleFocus}
        onBlur={handleBlur}
        onSelect={handleSelect}
      />
      {mountOverlay ? (
        <InnerOverlay
          active={open}
          restoreFocusRef={useExplicitRestoreRef ? focusHandleRef : undefined}
        />
      ) : null}
    </div>
  );
}

function AutofocusReplacementHarness({
  open,
  showInlineInput,
  blurs,
}: {
  open: boolean;
  showInlineInput: boolean;
  blurs: string[];
}) {
  const handleBlur = useCallback(() => {
    blurs.push("blur");
  }, [blurs]);
  return (
    <div>
      <InnerOverlay active={open} />
      {showInlineInput ? (
        <input autoFocus data-testid="inline-autofocus-input" onBlur={handleBlur} />
      ) : null}
    </div>
  );
}

function PassiveFocusOrderHarness({
  open,
  openedAfterClose,
}: {
  open: boolean;
  openedAfterClose: string[];
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const onFocusIn = (event: FocusEvent) => {
      if (!open && trigger.contains(event.target as Node)) {
        openedAfterClose.push("focusin-while-enabled");
      }
    };
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [open, openedAfterClose]);

  return (
    <div>
      <button ref={triggerRef} type="button" data-testid="passive-trigger">
        Trigger
      </button>
      <InnerOverlay active={open} restoreFocusRef={triggerRef} />
    </div>
  );
}

describe("useOverlayRegistration in the browser", () => {
  let root: Root;
  let container: HTMLDivElement;
  let opener: HTMLButtonElement;

  beforeEach(() => {
    container = document.createElement("div");
    opener = document.createElement("button");
    opener.textContent = "Open";
    document.body.append(opener, container);
    root = createRegistriesRoot(container);
    opener.focus();
  });

  afterEach(() => {
    root.unmount();
    document.body.replaceChildren();
  });

  async function renderHarness(active: boolean, showScope: boolean): Promise<void> {
    flushSync(() => {
      root.render(<OverlayHarness active={active} showScope={showScope} />);
    });
    await nextFrame();
  }

  it("skips focus restoration for active scope detach but restores focus when closing", async () => {
    await renderHarness(true, true);

    const input = document.querySelector<HTMLInputElement>('[data-testid="overlay-input"]');
    expect(input).toBeTruthy();
    input?.focus();
    await nextFrame();
    expect(document.activeElement).not.toBe(opener);

    const originalFocus = opener.focus.bind(opener);
    let openerFocusCalls = 0;
    opener.focus = () => {
      openerFocusCalls += 1;
      originalFocus();
    };

    await renderHarness(true, false);

    expect(openerFocusCalls).toBe(0);

    await renderHarness(false, false);

    expect(openerFocusCalls).toBe(1);
  });

  it("delivers React onFocus and onSelect after restoring focus to a textarea", async () => {
    const events: string[] = [];
    const selections: number[] = [];

    // Case 1: explicit restoreFocusRef handle closing via active: true -> false
    flushSync(() =>
      root.render(
        <TextareaOverlayHarness
          open={false}
          useExplicitRestoreRef
          events={events}
          selections={selections}
        />,
      ),
    );
    const textarea = document.querySelector<HTMLTextAreaElement>(
      '[data-testid="restored-textarea"]',
    )!;
    textarea.focus();
    events.length = 0;
    selections.length = 0;

    flushSync(() =>
      root.render(
        <TextareaOverlayHarness
          open
          useExplicitRestoreRef
          events={events}
          selections={selections}
        />,
      ),
    );
    await nextFrame();
    document.querySelector<HTMLInputElement>('[data-testid="overlay-search"]')?.focus();
    expect(document.activeElement).not.toBe(textarea);

    flushSync(() =>
      root.render(
        <TextareaOverlayHarness
          open={false}
          useExplicitRestoreRef
          events={events}
          selections={selections}
        />,
      ),
    );
    await nextFrame();
    expect(document.activeElement).toBe(textarea);
    expect(events).toContain("focus");

    textarea.value = "/h";
    textarea.setSelectionRange(2, 2);
    textarea.dispatchEvent(new KeyboardEvent("keyup", { key: "h", bubbles: true }));
    expect(selections).toContain(2);

    // Case 2: captured activeElement closing via unmount while active
    events.length = 0;
    selections.length = 0;
    textarea.value = "";
    textarea.setSelectionRange(0, 0);
    flushSync(() =>
      root.render(
        <TextareaOverlayHarness
          open
          mountOverlay
          useExplicitRestoreRef={false}
          events={events}
          selections={selections}
        />,
      ),
    );
    await nextFrame();
    document.querySelector<HTMLInputElement>('[data-testid="overlay-search"]')?.focus();
    expect(document.activeElement).not.toBe(textarea);

    flushSync(() =>
      root.render(
        <TextareaOverlayHarness
          open
          mountOverlay={false}
          useExplicitRestoreRef={false}
          events={events}
          selections={selections}
        />,
      ),
    );
    await nextFrame();
    expect(document.activeElement).toBe(textarea);
    expect(events).toContain("focus");

    textarea.value = "/help";
    textarea.setSelectionRange(5, 5);
    textarea.dispatchEvent(new KeyboardEvent("keyup", { key: "p", bubbles: true }));
    expect(selections).toContain(5);
  });

  it("does not steal focus when another overlay opens in the same commit", async () => {
    function StackedHarness({ which }: { which: "first" | "second" }) {
      const firstScope = useOverlayRegistration({
        keys: ["Escape"],
        active: which === "first",
        layer: 20,
        onKeyDown: () => false,
      });
      const secondScope = useOverlayRegistration({
        keys: ["Escape"],
        active: which === "second",
        layer: 30,
        onKeyDown: () => false,
      });
      return (
        <div>
          {which === "first" ? (
            <div ref={firstScope.ref as RefCallback<HTMLDivElement>} tabIndex={-1}>
              <input data-testid="first-input" />
            </div>
          ) : (
            <div ref={secondScope.ref as RefCallback<HTMLDivElement>} tabIndex={-1}>
              <input data-testid="second-input" />
            </div>
          )}
        </div>
      );
    }

    flushSync(() => root.render(<StackedHarness which="first" />));
    await nextFrame();
    document.querySelector<HTMLInputElement>('[data-testid="first-input"]')?.focus();

    flushSync(() => root.render(<StackedHarness which="second" />));
    const secondInput = document.querySelector<HTMLInputElement>('[data-testid="second-input"]')!;
    secondInput.focus();
    await nextFrame();

    expect(document.activeElement).toBe(secondInput);
  });

  it("does not steal focus from an autofocused input mounted in the same commit", async () => {
    const blurs: string[] = [];

    flushSync(() =>
      root.render(<AutofocusReplacementHarness open showInlineInput={false} blurs={blurs} />),
    );
    await nextFrame();
    document.querySelector<HTMLInputElement>('[data-testid="overlay-search"]')?.focus();
    expect(document.activeElement).not.toBe(opener);

    flushSync(() =>
      root.render(<AutofocusReplacementHarness open={false} showInlineInput blurs={blurs} />),
    );
    await nextFrame();

    const inlineInput = document.querySelector<HTMLInputElement>(
      '[data-testid="inline-autofocus-input"]',
    );
    expect(inlineInput).toBeTruthy();
    expect(document.activeElement).toBe(inlineInput);
    expect(blurs).toEqual([]);
  });

  it("restores focus during layout effects before passive focusin listeners re-enable", async () => {
    const openedAfterClose: string[] = [];

    flushSync(() =>
      root.render(<PassiveFocusOrderHarness open={false} openedAfterClose={openedAfterClose} />),
    );
    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="passive-trigger"]')!;
    trigger.focus();
    openedAfterClose.length = 0;

    flushSync(() =>
      root.render(<PassiveFocusOrderHarness open openedAfterClose={openedAfterClose} />),
    );
    await nextFrame();
    document.querySelector<HTMLInputElement>('[data-testid="overlay-search"]')?.focus();
    expect(document.activeElement).not.toBe(trigger);

    flushSync(() =>
      root.render(<PassiveFocusOrderHarness open={false} openedAfterClose={openedAfterClose} />),
    );
    await nextFrame();

    expect(document.activeElement).toBe(trigger);
    expect(openedAfterClose).toEqual([]);
  });

  it("restores focus to the non-first opener button when a fading upper overlay closes over a lower overlay", async () => {
    function StackedHarness({ upperActive }: { upperActive: boolean }) {
      const setLowerScope = useOverlayRegistration({
        keys: ["Escape"],
        active: true,
        layer: 10,
        onKeyDown: () => false,
      });
      const setUpperScope = useOverlayRegistration({
        keys: ["Escape"],
        active: upperActive,
        layer: 30,
        onKeyDown: () => false,
      });
      return (
        <>
          <div
            data-testid="lower-scope"
            ref={setLowerScope.ref as RefCallback<HTMLDivElement>}
            tabIndex={-1}
          >
            <button data-testid="lower-first" type="button">
              Back
            </button>
            <button data-testid="lower-second" type="button">
              Settings
            </button>
          </div>
          <div
            data-testid="upper-scope"
            ref={setUpperScope.ref as RefCallback<HTMLDivElement>}
            tabIndex={-1}
          >
            <button data-testid="upper-close" type="button">
              Close
            </button>
          </div>
        </>
      );
    }

    flushSync(() => {
      root.render(<StackedHarness upperActive={false} />);
    });
    await nextFrame();

    const lowerSecond = document.querySelector<HTMLButtonElement>('[data-testid="lower-second"]');
    expect(lowerSecond).toBeTruthy();
    lowerSecond?.focus();
    expect(document.activeElement).toBe(lowerSecond);

    flushSync(() => {
      root.render(<StackedHarness upperActive />);
    });
    await nextFrame();

    const upperClose = document.querySelector<HTMLButtonElement>('[data-testid="upper-close"]');
    expect(document.activeElement).toBe(upperClose);

    // Keep upper-scope mounted while closing (mirrors AdaptiveModalSheet's web fade-out).
    flushSync(() => {
      root.render(<StackedHarness upperActive={false} />);
    });
    await nextFrame();

    expect(document.activeElement).toBe(lowerSecond);
  });
});

describe("hasOpenDomPopover", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("is true only while a popover is shown", () => {
    const panel = document.createElement("div");
    panel.setAttribute("popover", "manual");
    document.body.append(panel);
    expect(hasOpenDomPopover()).toBe(false);
    panel.showPopover();
    expect(hasOpenDomPopover()).toBe(true);
    panel.hidePopover();
    expect(hasOpenDomPopover()).toBe(false);
  });
});

describe("Escape with a plugin popover open", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("leaves other keys to the shortcuts while a popover is open", () => {
    const panel = document.createElement("div");
    panel.setAttribute("popover", "manual");
    document.body.append(panel);
    panel.showPopover();
    expect(keyBelongsToDomPopover({ key: "Enter" })).toBe(false);
    expect(keyBelongsToDomPopover({ key: "Escape" })).toBe(true);
  });
});

describe("DOM source through the shared resolver", () => {
  it("uses user rebinds from a focused composer and cancels the DOM default", async () => {
    const { attachDomKeyboardSource } = await import("@/keyboard/internal/sources/dom.web");
    const { createKeyboardPipeline } = await import("@/keyboard/internal/pipeline");
    const { createOverlayRegistry } = await import("@/keyboard/internal/overlays");
    const { createRecordingCoreRegistries } = await import("@/core-actions/testing");
    const core = createRecordingCoreRegistries({ "command-center-toggle-cmd-k-mac": "Cmd+J" });
    const input = document.createElement("textarea");
    input.dataset.testid = "message-input-root";
    document.body.append(input);
    input.focus();
    const pipeline = createKeyboardPipeline({
      getContext: () => ({ isMac: true, usesDesktopBindings: false, commandCenterOpen: false }),
      keybindings: core.keybindings,
      isCapturing: () => false,
      overlays: createOverlayRegistry(),
    });
    const detach = attachDomKeyboardSource({
      keyDown: pipeline.keyDown,
      keyUp() {},
      blur() {},
      commandCenterOpen: () => false,
      subscribeCommandCenter: () => () => {},
      activeScopes: () => [],
      subscribeScopes: () => () => {},
    });
    const event = new KeyboardEvent("keydown", {
      key: "j",
      code: "KeyJ",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(event);
    expect(core.ranIds()).toEqual(["paseo/command-center.toggle"]);
    expect(event.defaultPrevented).toBe(true);
    detach();
    pipeline.dispose();
    input.remove();
  });
});

it("recognizes a hardware keyboard from modified input without a fine pointer", async () => {
  const { createWebHardwareKeyboardPresence } = await import("@/keyboard/internal/presence.web");
  const presence = createWebHardwareKeyboardPresence(window.matchMedia("(width: 0px)"), window);
  const values: boolean[] = [];
  const release = presence.subscribe(() => values.push(presence.getSnapshot()));
  expect(presence.getSnapshot()).toBe(false);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA" }));
  expect(presence.getSnapshot()).toBe(false);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true }));
  expect(presence.getSnapshot()).toBe(true);
  expect(values).toEqual([true]);
  release();
});

function LayerHarness({ active, child }: { active: boolean; child: boolean }) {
  const layer = useGlobalOverlayLayer("modal", active);
  useOverlayRegistration({
    active: child,
    layer: 200,
    keys: ["Escape"],
    manageFocus: false,
    onKeyDown: () => false,
  });
  return <span data-testid="layer">{layer}</span>;
}

it("keeps the opening layer across rerenders and captures a new layer on reopening", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRegistriesRoot(container);
  function render(active: boolean, child: boolean) {
    flushSync(() => root.render(<LayerHarness active={active} child={child} />));
    return container.textContent;
  }
  try {
    expect(render(false, false)).toBe("20");
    expect(render(true, false)).toBe("20");
    expect(render(true, true)).toBe("20");
    expect(render(true, true)).toBe("20");
    render(false, true);
    expect(render(true, true)).toBe("220");
  } finally {
    root.unmount();
    container.remove();
  }
});

const ARCHIVE = "test/workspace.archive";

function CoveringOverlay({
  manageFocus,
  inside,
  ran,
}: {
  manageFocus: boolean;
  inside: boolean;
  ran: string[];
}) {
  const overlay = useOverlayRegistration({
    name: "paseo/dialog",
    keys: ["Escape"],
    active: true,
    layer: 20,
    manageFocus,
    onKeyDown: () => false,
  });
  return (
    <div ref={overlay.ref as RefCallback<HTMLDivElement>} tabIndex={-1}>
      <ActionScope activation={overlay.actionScope}>
        <ArchiveHandler name="inside" ran={ran} enabled={inside} />
      </ActionScope>
    </div>
  );
}

function ArchiveHandler({ name, ran, enabled }: { name: string; ran: string[]; enabled: boolean }) {
  useActionHandler(
    ARCHIVE,
    () => {
      ran.push(name);
    },
    { enabled },
  );
  return null;
}

describe("an overlay registration covers the app while it holds focus", () => {
  function setup() {
    const scopes = createActionScopeStore();
    const actions = createActionRegistry({ scopes });
    actions.registerAction({ id: ARCHIVE, title: "Archive" });
    const ran: string[] = [];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const show = (overlay: "none" | "dialog" | "dialog with handler" | "keys only") =>
      flushSync(() =>
        root.render(
          <ActionRegistryProvider actions={actions} scopes={scopes}>
            <ArchiveHandler name="beneath" ran={ran} enabled />
            {overlay === "none" ? null : (
              <CoveringOverlay
                manageFocus={overlay !== "keys only"}
                inside={overlay === "dialog with handler"}
                ran={ran}
              />
            )}
          </ActionRegistryProvider>,
        ),
      );
    const teardown = () => {
      root.unmount();
      container.remove();
    };
    return { actions, ran, show, teardown };
  }

  it("hides a handler mounted in no scope beneath a dialog, and keeps the one inside it", () => {
    const { actions, ran, show, teardown } = setup();
    try {
      show("dialog");
      expect(actions.dispatch(ARCHIVE)).toBe(false);
      show("dialog with handler");
      actions.dispatch(ARCHIVE);
      show("none");
      actions.dispatch(ARCHIVE);
      expect(ran).toEqual(["inside", "beneath"]);
    } finally {
      teardown();
    }
  });

  it("leaves the app uncovered when the registration only claims keys", () => {
    const { actions, ran, show, teardown } = setup();
    try {
      show("keys only");
      actions.dispatch(ARCHIVE);
      expect(ran).toEqual(["beneath"]);
    } finally {
      teardown();
    }
  });

  it("suppresses keyboard-nav focus modality on programmatic overlay open and restore, while preserving Tab wrapping", async () => {
    const { installWebFocusModality, isWebKeyboardFocusNavActive } =
      await import("@/styles/web-focus-modality");
    const uninstall = installWebFocusModality();
    const container = document.createElement("div");
    const opener = document.createElement("button");
    opener.textContent = "Open";
    document.body.append(opener, container);
    const root = createRegistriesRoot(container);

    function TwoButtonOverlay({ active }: { active: boolean }) {
      const overlay = useOverlayRegistration({
        keys: ["Escape"],
        active,
        layer: 20,
        onKeyDown: () => false,
      });
      return active ? (
        <div
          data-testid="modal-scope"
          ref={overlay.ref as RefCallback<HTMLDivElement>}
          tabIndex={-1}
        >
          <button data-testid="modal-first" type="button">
            First
          </button>
          <button data-testid="modal-last" type="button">
            Last
          </button>
        </div>
      ) : null;
    }

    try {
      opener.focus();
      // Simulate user previously navigating via Tab so keyboard-nav was active before opening.
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
      );
      expect(isWebKeyboardFocusNavActive()).toBe(true);

      flushSync(() => root.render(<TwoButtonOverlay active />));
      await nextFrame();

      const first = document.querySelector<HTMLButtonElement>('[data-testid="modal-first"]')!;
      const last = document.querySelector<HTMLButtonElement>('[data-testid="modal-last"]')!;
      expect(document.activeElement).toBe(first);
      expect(isWebKeyboardFocusNavActive()).toBe(false);

      // Tab-wrapping inside the focus trap re-activates keyboard-nav modality.
      last.focus();
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
      );
      expect(document.activeElement).toBe(first);
      expect(isWebKeyboardFocusNavActive()).toBe(true);

      // Ctrl+Tab at the end of an overlay's focus order must not wrap focus or light up focus rings.
      last.focus();
      const ctrlTabEvent = new KeyboardEvent("keydown", {
        key: "Tab",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ctrlTabEvent);
      expect(ctrlTabEvent.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(last);
      expect(isWebKeyboardFocusNavActive()).toBe(false);
      expect(document.documentElement.hasAttribute("data-keyboard-nav")).toBe(false);

      // Programmatic focus restoration on close clears keyboard-nav modality so opener gets no stray ring.
      flushSync(() => root.render(<TwoButtonOverlay active={false} />));
      await nextFrame();
      expect(document.activeElement).toBe(opener);
      expect(isWebKeyboardFocusNavActive()).toBe(false);
    } finally {
      root.unmount();
      container.remove();
      opener.remove();
      uninstall();
    }
  });
});
