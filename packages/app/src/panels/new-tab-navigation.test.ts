import { describe, expect, it, vi } from "vitest";
import type { KeyboardInputEvent } from "@/keyboard";
import { createNewTabNavigationController, type NewTabNavigableRow } from "./new-tab-navigation";

function keyEvent(
  key: string,
  overrides: Partial<KeyboardInputEvent> = {},
): KeyboardInputEvent & { prevented: boolean; stopped: boolean } {
  const event = {
    key,
    code: key,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    prevented: false,
    stopped: false,
    preventDefault() {
      event.prevented = true;
    },
    stopPropagation() {
      event.stopped = true;
    },
    ...overrides,
  };
  return event;
}

describe("createNewTabNavigationController", () => {
  it("auto-selects first enabled row when interactive with a hardware keyboard and navigates with wrapping", () => {
    const activated: string[] = [];
    const scrolled: string[] = [];
    const focusA = vi.fn();
    const focusB = vi.fn();
    const focusC = vi.fn();

    const rows: NewTabNavigableRow[] = [
      { id: "disabled", disabled: true, activate: () => activated.push("disabled") },
      { id: "a", disabled: false, activate: () => activated.push("a") },
      { id: "b", disabled: false, activate: () => activated.push("b") },
      { id: "c", disabled: false, activate: () => activated.push("c") },
    ];

    const controller = createNewTabNavigationController({
      hasFocusedTextInput: () => false,
      onFocusPane: () => {},
      onScrollRowIntoView: (id) => scrolled.push(id),
      scheduleMicrotask: (cb) => cb(),
    });
    controller.registerNode("a", { focus: focusA });
    controller.registerNode("b", { focus: focusB });
    controller.registerNode("c", { focus: focusC });
    controller.setRows(rows);
    controller.setEnvironment({ isInteractive: true, hasHardwareKeyboard: true });

    expect(controller.getSnapshot()).toEqual({
      activeRowId: "a",
      selectionOwned: true,
      suppressHover: false,
    });
    expect(focusA).toHaveBeenCalledTimes(1);

    expect(controller.handleKeyDown(keyEvent("ArrowUp"))).toBe(true);
    expect(controller.getSnapshot().activeRowId).toBe("c");
    expect(controller.getSnapshot().suppressHover).toBe(true);
    expect(scrolled).toEqual(["c"]);

    expect(controller.handleKeyDown(keyEvent("Home"))).toBe(true);
    expect(controller.getSnapshot().activeRowId).toBe("a");

    expect(controller.handleKeyDown(keyEvent("End"))).toBe(true);
    expect(controller.getSnapshot().activeRowId).toBe("c");

    expect(controller.handleKeyDown(keyEvent("Enter"))).toBe(true);
    expect(activated).toEqual(["c"]);
  });

  it("releases ownership on external blur while keeping ownership across row-to-row focus moves", () => {
    const activated: string[] = [];
    const pendingMicrotasks: Array<() => void> = [];
    const rows: NewTabNavigableRow[] = [
      { id: "a", disabled: false, activate: () => activated.push("a") },
      { id: "b", disabled: false, activate: () => activated.push("b") },
    ];

    const controller = createNewTabNavigationController({
      hasFocusedTextInput: () => false,
      onFocusPane: () => {},
      scheduleMicrotask: (cb) => {
        pendingMicrotasks.push(cb);
      },
    });
    controller.registerNode("a", {
      focus: () => controller.onRowFocus("a"),
    });
    controller.registerNode("b", {
      focus: () => {
        // Real focus transition blurs outgoing row before focusing incoming row.
        controller.onRowBlur("a");
        controller.onRowFocus("b");
      },
    });
    controller.setRows(rows);
    controller.setEnvironment({ isInteractive: true, hasHardwareKeyboard: true });

    // Programmatic ArrowDown keeps selectionOwned true across blur("a") -> focus("b").
    expect(controller.handleKeyDown(keyEvent("ArrowDown"))).toBe(true);
    expect(controller.getSnapshot().activeRowId).toBe("b");
    expect(controller.getSnapshot().selectionOwned).toBe(true);

    // Flush microtasks, then blur onto an external control (e.g. Edit Profiles button).
    while (pendingMicrotasks.length > 0) pendingMicrotasks.shift()?.();
    controller.onRowBlur("b");
    expect(controller.getSnapshot().selectionOwned).toBe(false);
    expect(controller.handleKeyDown(keyEvent("Enter"))).toBe(false);
    expect(activated).toEqual([]);
  });

  it("falls back to the first enabled row when the active row disappears or becomes disabled", () => {
    const focusB = vi.fn();
    const controller = createNewTabNavigationController({
      hasFocusedTextInput: () => false,
      onFocusPane: () => {},
      scheduleMicrotask: (cb) => cb(),
    });
    controller.registerNode("b", { focus: focusB });
    controller.setRows([
      { id: "a", disabled: false, activate: () => {} },
      { id: "b", disabled: false, activate: () => {} },
    ]);
    controller.setEnvironment({ isInteractive: true, hasHardwareKeyboard: true });
    expect(controller.getSnapshot().activeRowId).toBe("a");

    controller.setRows([
      { id: "a", disabled: true, activate: () => {} },
      { id: "b", disabled: false, activate: () => {} },
    ]);
    expect(controller.getSnapshot().activeRowId).toBe("b");
    expect(focusB).toHaveBeenCalledTimes(1);
  });

  it("focuses pane and schedules row-0 refocus only on empty background pointer-down, and coordinates hover", () => {
    const onFocusPane = vi.fn();
    const focusA = vi.fn();
    const focusB = vi.fn();
    let pendingFrame: (() => void) | null = null;
    const controller = createNewTabNavigationController({
      hasFocusedTextInput: () => false,
      onFocusPane,
      scheduleFrame: (cb) => {
        pendingFrame = cb;
        return () => {
          pendingFrame = null;
        };
      },
      scheduleMicrotask: (cb) => cb(),
    });
    controller.registerNode("a", { focus: focusA });
    controller.registerNode("b", { focus: focusB });
    controller.setRows([
      { id: "a", disabled: false, activate: () => {} },
      { id: "b", disabled: false, activate: () => {} },
    ]);
    controller.setEnvironment({ isInteractive: true, hasHardwareKeyboard: true });
    focusA.mockClear();

    // Pointer-down on an interactive control focuses the pane but does not steal focus back to row 0.
    controller.onControlPointerDown();
    controller.onContainerPointerDown();
    expect(onFocusPane).toHaveBeenCalledTimes(1);
    expect(pendingFrame).toBeNull();

    // Pointer-down on empty background schedules row-0 refocus.
    controller.onContainerPointerDown();
    expect(onFocusPane).toHaveBeenCalledTimes(2);
    expect(pendingFrame).not.toBeNull();
    pendingFrame!();
    expect(focusA).toHaveBeenCalledTimes(1);

    // Moving pointer onto row b moves selection and focus; stationary pointer does not override ArrowUp.
    controller.onRowPointerMove("b", false, { x: 10, y: 40 });
    expect(controller.getSnapshot().activeRowId).toBe("b");
    expect(focusB).toHaveBeenCalledTimes(1);

    controller.handleKeyDown(keyEvent("ArrowUp"));
    expect(controller.getSnapshot().activeRowId).toBe("a");
    expect(controller.getSnapshot().suppressHover).toBe(true);

    controller.onRowPointerMove("b", false, { x: 10, y: 40 });
    expect(controller.getSnapshot().activeRowId).toBe("a");
    expect(controller.getSnapshot().suppressHover).toBe(true);

    controller.onRowPointerMove("b", false, { x: 12, y: 40 });
    expect(controller.getSnapshot().activeRowId).toBe("b");
    expect(controller.getSnapshot().suppressHover).toBe(false);
  });

  it("does not steal focus on initial mount while a focus-managing overlay is open", () => {
    const focusA = vi.fn();
    let overlayOpen = true;
    const controller = createNewTabNavigationController({
      hasFocusedTextInput: () => false,
      hasActiveOverlay: () => overlayOpen,
      onFocusPane: () => {},
      scheduleMicrotask: (cb) => cb(),
    });
    controller.registerNode("a", { focus: focusA });
    controller.setRows([{ id: "a", disabled: false, activate: () => {} }]);
    controller.setEnvironment({ isInteractive: true, hasHardwareKeyboard: true });

    expect(focusA).not.toHaveBeenCalled();
    expect(controller.getSnapshot().selectionOwned).toBe(false);

    overlayOpen = false;
    controller.setEnvironment({ isInteractive: true, hasHardwareKeyboard: true });
    expect(focusA).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().activeRowId).toBe("a");
    expect(controller.getSnapshot().selectionOwned).toBe(true);
  });

  it("keeps keyboard navigation alive when focus fires before the previous row's blur (GPUI focus order)", () => {
    const controller = createNewTabNavigationController({
      hasFocusedTextInput: () => false,
      onFocusPane: () => {},
      scheduleMicrotask: (cb) => cb(),
    });
    let currentFocused: string | null = null;
    const registerOutOfOrderNode = (id: string) => {
      controller.registerNode(id, {
        focus: () => {
          const prev = currentFocused;
          currentFocused = id;
          // GPUI can deliver onFocus(next) before onBlur(prev), clearing pendingFocusRowId first.
          controller.onRowFocus(id);
          if (prev !== null && prev !== id) {
            controller.onRowBlur(prev);
          }
        },
      });
    };

    registerOutOfOrderNode("agent");
    registerOutOfOrderNode("terminal");
    registerOutOfOrderNode("diff");
    controller.setRows([
      { id: "agent", disabled: false, activate: () => {} },
      { id: "terminal", disabled: false, activate: () => {} },
      { id: "diff", disabled: false, activate: () => {} },
    ]);
    controller.setEnvironment({ isInteractive: true, hasHardwareKeyboard: true });
    expect(controller.getSnapshot().activeRowId).toBe("agent");

    // Revisit Terminal via down -> down -> up, then continue navigating.
    expect(controller.handleKeyDown(keyEvent("ArrowDown"))).toBe(true);
    expect(controller.getSnapshot().activeRowId).toBe("terminal");
    expect(controller.handleKeyDown(keyEvent("ArrowDown"))).toBe(true);
    expect(controller.getSnapshot().activeRowId).toBe("diff");
    expect(controller.handleKeyDown(keyEvent("ArrowUp"))).toBe(true);
    expect(controller.getSnapshot().activeRowId).toBe("terminal");
    expect(controller.getSnapshot().selectionOwned).toBe(true);

    // Must not freeze on revisited row.
    expect(controller.handleKeyDown(keyEvent("ArrowDown"))).toBe(true);
    expect(controller.getSnapshot().activeRowId).toBe("diff");

    // End -> Home -> ArrowDown must also keep ownership intact.
    expect(controller.handleKeyDown(keyEvent("End"))).toBe(true);
    expect(controller.getSnapshot().activeRowId).toBe("diff");
    expect(controller.handleKeyDown(keyEvent("Home"))).toBe(true);
    expect(controller.getSnapshot().activeRowId).toBe("agent");
    expect(controller.handleKeyDown(keyEvent("ArrowDown"))).toBe(true);
    expect(controller.getSnapshot().activeRowId).toBe("terminal");
  });
});
