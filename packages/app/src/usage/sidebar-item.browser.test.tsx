import React, { act, Profiler, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { View } from "react-native";
import { i18n } from "@/i18n/i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PinnedUsageSource, UsageSidebarItemState } from "./pinned";
import { UsageItemButton } from "./sidebar-item";

beforeEach(() => vi.stubGlobal("React", React));

interface FiberNode {
  type: unknown;
  child: FiberNode | null;
  sibling: FiberNode | null;
}

function fiberName(type: unknown): string | null {
  if (typeof type === "function") {
    return (type as { displayName?: string }).displayName || type.name || null;
  }
  if (!type || typeof type !== "object") return null;
  const obj = type as { displayName?: string; render?: unknown; type?: unknown };
  return obj.displayName || fiberName(obj.render) || fiberName(obj.type);
}

function countMountedFibers(
  container: HTMLElement,
  targetNames: Set<string>,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const name of targetNames) counts[name] = 0;

  const rootKey = Object.keys(container).find((k) => k.startsWith("__reactContainer$"));
  if (!rootKey) return counts;
  const fiberRoot = Reflect.get(container, rootKey) as {
    stateNode?: { current?: FiberNode };
  } | null;
  const rootFiber = fiberRoot?.stateNode?.current ?? (Reflect.get(container, rootKey) as FiberNode);
  if (!rootFiber) return counts;

  const stack: FiberNode[] = [rootFiber];
  while (stack.length > 0) {
    const fiber = stack.pop()!;
    const name = typeof fiber.type === "string" ? null : fiberName(fiber.type);
    if (name && targetNames.has(name)) {
      counts[name] = (counts[name] ?? 0) + 1;
    }
    for (let child = fiber.child; child; child = child.sibling) {
      stack.push(child);
    }
  }
  return counts;
}

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

const WIDTH_244 = { width: 244 };
const WIDTH_90 = { width: 90 };
const NOOP = () => {};
const STATE_1: UsageSidebarItemState = {
  kind: "summary",
  sources: [makeSource("31%")],
  complete: true,
};
const STATE_2: UsageSidebarItemState = {
  kind: "summary",
  sources: [makeSource("88%")],
  complete: true,
};
const ENTRY_STATE: UsageSidebarItemState = { kind: "entry" };

let itemCommits = 0;
function handleProfilerRender() {
  itemCommits += 1;
}

function mount(node: ReactNode): HTMLDivElement {
  const container = document.createElement("div");
  container.style.cssText = "width:260px;padding:8px;";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={i18n}>
        <View style={WIDTH_244}>{node}</View>
      </I18nextProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  itemCommits = 0;
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

function makeSource(percent: string): PinnedUsageSource {
  return {
    key: "claude:acct",
    icon: null,
    hasError: false,
    values: [
      {
        key: "claude:acct/5h",
        label: `Claude 5h ${percent}`,
        valueText: percent,
        shortLabel: "5h",
        compactLabel: "5h",
        meter: { percent: 31, tone: "default" },
      },
    ],
  };
}

describe("UsageItemButton measurement and hover stability", () => {
  it("unmounts off-screen measurement copies once settled and avoids re-rendering PinnedUsageLine on hover/press", async () => {
    itemCommits = 0;

    const container = mount(
      <Profiler id="usage-item" onRender={handleProfilerRender}>
        <UsageItemButton label="Usage" state={STATE_1} errorLabel="Error" onPress={NOOP} />
      </Profiler>,
    );

    // Wait for layout measurement to settle and visible summary to appear.
    await expect
      .poll(() =>
        container.querySelector('[data-testid="sidebar-usage"]')?.getAttribute("aria-busy"),
      )
      .toBe("false");
    expect(
      container.querySelector('[data-testid="sidebar-usage-pinned-value"]')?.textContent,
    ).toContain("31%");

    // Once settled, only the 1 visible PinnedUsageLine remains mounted (0 hidden copies).
    await expect
      .poll(
        () =>
          countMountedFibers(container, new Set(["PinnedUsageLine", "UsageSourceIcon"]))
            .UsageSourceIcon,
      )
      .toBe(1);

    // Hover and press interactions must not re-render UsageItemButton or PinnedUsageLine.
    const trigger = container.querySelector('[data-testid="sidebar-usage"]');
    if (!(trigger instanceof HTMLElement)) throw new Error("sidebar-usage missing");
    itemCommits = 0;

    act(() => {
      trigger.dispatchEvent(
        new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", isPrimary: true }),
      );
      trigger.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", isPrimary: true }),
      );
      trigger.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse", isPrimary: true }),
      );
      trigger.dispatchEvent(
        new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", isPrimary: true }),
      );
    });

    expect(itemCommits).toBe(0);
    expect(countMountedFibers(container, new Set(["UsageSourceIcon"])).UsageSourceIcon).toBe(1);

    // Changing measureKey remounts measurement copies, settles to the new value, and unmounts them again.
    const root = mounted[0]!.root;
    act(() => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <View style={WIDTH_244}>
            <Profiler id="usage-item" onRender={handleProfilerRender}>
              <UsageItemButton label="Usage" state={STATE_2} errorLabel="Error" onPress={NOOP} />
            </Profiler>
          </View>
        </I18nextProvider>,
      );
    });
    await expect
      .poll(
        () =>
          container.querySelector('[data-testid="sidebar-usage-pinned-value"]')?.textContent ?? "",
      )
      .toContain("88%");
    await expect
      .poll(() => countMountedFibers(container, new Set(["UsageSourceIcon"])).UsageSourceIcon)
      .toBe(1);

    // Narrowing available width recomputes layout from cached widths without remounting measurement copies.
    act(() => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <View style={WIDTH_90}>
            <Profiler id="usage-item" onRender={handleProfilerRender}>
              <UsageItemButton label="Usage" state={STATE_2} errorLabel="Error" onPress={NOOP} />
            </Profiler>
          </View>
        </I18nextProvider>,
      );
    });
    await expect
      .poll(() => countMountedFibers(container, new Set(["UsageSourceIcon"])).UsageSourceIcon)
      .toBe(1);

    // Entry state renders plain Usage row with zero measurement copies.
    act(() => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <View style={WIDTH_244}>
            <Profiler id="usage-item" onRender={handleProfilerRender}>
              <UsageItemButton
                label="Usage"
                state={ENTRY_STATE}
                errorLabel="Error"
                onPress={NOOP}
              />
            </Profiler>
          </View>
        </I18nextProvider>,
      );
    });
    expect(container.textContent).toContain("Usage");
    expect(countMountedFibers(container, new Set(["UsageSourceIcon"])).UsageSourceIcon).toBe(0);
  });
});
