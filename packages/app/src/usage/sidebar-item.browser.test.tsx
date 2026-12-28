import React, { act, Profiler, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { View } from "react-native";
import { i18n } from "@/i18n/i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PinnedUsageSource, UsageSidebarItemState } from "./pinned";
import { UsageItemButton, UsageSidebarRoot } from "./sidebar-item";
import { useUsageSummaryLines } from "./summary-lines";

beforeEach(() => vi.stubGlobal("React", React));

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

const WIDTH_244 = { width: 244 };
const WIDTH_90 = { width: 90 };
const NOOP = () => {};

function makeSource(percent: string): PinnedUsageSource {
  return {
    key: "claude:acct",
    icon: null,
    tag: null,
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
const LOADING_STATE: UsageSidebarItemState = { kind: "loading" };
const ENTRY_STATE: UsageSidebarItemState = { kind: "entry" };

let itemCommits = 0;
function handleProfilerRender() {
  itemCommits += 1;
}

/** Mounts a row in a padded box of the given width; `render` replaces what this row shows. */
function mountRow(node: ReactNode, width: number) {
  const container = document.createElement("div");
  container.style.cssText = `width:${width}px;padding:8px;`;
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (next: ReactNode) => {
    act(() => {
      root.render(<I18nextProvider i18n={i18n}>{next}</I18nextProvider>);
    });
  };
  render(node);
  mounted.push({ root, container });
  return { container, render };
}

function mount(node: ReactNode): HTMLDivElement {
  return mountRow(<View style={WIDTH_244}>{node}</View>, 260).container;
}

afterEach(() => {
  itemCommits = 0;
  useUsageSummaryLines.setState({ lines: 1 });
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe("UsageItemButton measurement and hover stability", () => {
  it("unmounts off-screen measurement copies once settled and avoids re-rendering PinnedUsageLine on hover/press", async () => {
    itemCommits = 0;

    const container = mount(
      <Profiler id="usage-item" onRender={handleProfilerRender}>
        <UsageItemButton
          label="Usage"
          state={STATE_1}
          errorLabel="Error"
          onPress={NOOP}
          typographyKey="14:system"
        />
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

    // Once settled, the hidden off-screen measurement container is removed from the DOM.
    const trigger = container.querySelector('[data-testid="sidebar-usage"]');
    if (!(trigger instanceof HTMLElement)) throw new Error("sidebar-usage missing");
    await expect.poll(() => container.querySelectorAll('[aria-hidden="true"]').length).toBe(0);
    expect(trigger.parentElement?.children.length).toBe(1);
    expect(container.querySelectorAll('[data-testid="sidebar-usage-source"]').length).toBe(1);

    // Hover and press interactions must not re-render UsageItemButton or remount measurement copies.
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
    expect(trigger.parentElement?.children.length).toBe(1);
    expect(container.querySelectorAll('[aria-hidden="true"]').length).toBe(0);

    // Changing measureKey remounts measurement copies, settles to the new value, and unmounts them again.
    const root = mounted[0]!.root;
    act(() => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <View style={WIDTH_244}>
            <Profiler id="usage-item" onRender={handleProfilerRender}>
              <UsageItemButton
                label="Usage"
                state={STATE_2}
                errorLabel="Error"
                onPress={NOOP}
                typographyKey="14:system"
              />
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
    await expect.poll(() => container.querySelectorAll('[aria-hidden="true"]').length).toBe(0);
    expect(trigger.parentElement?.children.length).toBe(1);

    // Changing UI typography settings remounts measurement copies cleanly and settles again.
    act(() => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <View style={WIDTH_244}>
            <Profiler id="usage-item" onRender={handleProfilerRender}>
              <UsageItemButton
                label="Usage"
                state={STATE_2}
                errorLabel="Error"
                onPress={NOOP}
                typographyKey="18:mono"
              />
            </Profiler>
          </View>
        </I18nextProvider>,
      );
    });
    await expect.poll(() => container.querySelectorAll('[aria-hidden="true"]').length).toBe(0);
    expect(trigger.parentElement?.children.length).toBe(1);

    // Narrowing available width recomputes layout from cached widths without leaving measurement copies mounted.
    act(() => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <View style={WIDTH_90}>
            <Profiler id="usage-item" onRender={handleProfilerRender}>
              <UsageItemButton
                label="Usage"
                state={STATE_2}
                errorLabel="Error"
                onPress={NOOP}
                typographyKey="18:mono"
              />
            </Profiler>
          </View>
        </I18nextProvider>,
      );
    });
    await expect.poll(() => container.querySelectorAll('[aria-hidden="true"]').length).toBe(0);
    expect(trigger.parentElement?.children.length).toBe(1);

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
    expect(container.querySelector('[data-testid="sidebar-usage-pinned-value"]')).toBeNull();
    expect(container.querySelectorAll('[aria-hidden="true"]').length).toBe(0);
    expect(trigger.parentElement?.children.length).toBe(1);
  });

  it("renders a pulsing shape skeleton while loading and replaces it without height shift", async () => {
    const container = mount(
      <UsageItemButton label="Usage" state={LOADING_STATE} errorLabel="Error" onPress={NOOP} />,
    );
    const trigger = container.querySelector<HTMLElement>('[data-testid="sidebar-usage"]')!;
    const skeleton = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-usage-skeleton"]',
    )!;
    expect(trigger.getAttribute("aria-busy")).toBe("true");
    expect(skeleton).not.toBeNull();
    expect(skeleton.children.length).toBe(1);
    expect(container.textContent).toBe("");
    const loadingHeight = trigger.getBoundingClientRect().height;

    const root = mounted[0]!.root;
    act(() => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <View style={WIDTH_244}>
            <UsageItemButton label="Usage" state={STATE_1} errorLabel="Error" onPress={NOOP} />
          </View>
        </I18nextProvider>,
      );
    });
    await expect.poll(() => trigger.getAttribute("aria-busy")).toBe("false");
    expect(container.querySelector('[data-testid="sidebar-usage-skeleton"]')).toBeNull();
    expect(trigger.getBoundingClientRect().height).toBeCloseTo(loadingHeight, 0.5);

    // Remembered 2-line state renders two skeleton rows inside the 44px two-line container.
    act(() => {
      useUsageSummaryLines.setState({ lines: 2 });
      root.render(
        <I18nextProvider i18n={i18n}>
          <View style={WIDTH_244}>
            <UsageItemButton
              label="Usage"
              state={LOADING_STATE}
              errorLabel="Error"
              onPress={NOOP}
            />
          </View>
        </I18nextProvider>,
      );
    });
    const twoLineSkeleton = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-usage-skeleton"]',
    )!;
    expect(twoLineSkeleton.children.length).toBe(2);
    expect(trigger.getBoundingClientRect().height).toBeCloseTo(44, 0.5);
  });
});

/** Resizes the row's box in the DOM, the way a sidebar drag does, with no React render involved. */
function mountResizable(node: ReactNode, startWidth: number) {
  const row = mountRow(node, startWidth);
  return {
    ...row,
    resizeTo: async (width: number) => {
      row.container.style.width = `${width}px`;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    },
  };
}

function summaryText(container: HTMLElement): string {
  return Array.from(
    container.querySelectorAll('[data-testid="sidebar-usage-pinned-value"]'),
    (value) => value.textContent,
  ).join("|");
}

function summaryMeterCount(container: HTMLElement): number {
  return container.querySelectorAll('[data-testid="sidebar-usage-meter"]').length;
}

describe("UsageItemButton while its row resizes", () => {
  function renderItem(state: UsageSidebarItemState) {
    return (
      <Profiler id="usage-item" onRender={handleProfilerRender}>
        <UsageItemButton
          label="Usage"
          state={state}
          errorLabel="Error"
          onPress={NOOP}
          typographyKey="14:system"
        />
      </Profiler>
    );
  }

  async function settle(container: HTMLElement) {
    await expect
      .poll(() =>
        container.querySelector('[data-testid="sidebar-usage"]')?.getAttribute("aria-busy"),
      )
      .toBe("false");
    await expect
      .poll(() => container.querySelectorAll('[data-testid="sidebar-usage-measure"]').length)
      .toBe(0);
  }

  it("renders only when a width changes the layout, and ends on the layout the final width fits", async () => {
    const { container, resizeTo } = mountResizable(renderItem(STATE_1), 260);
    await settle(container);
    const wideSummary = summaryText(container);
    expect(wideSummary).toContain("31%");
    expect(summaryMeterCount(container)).toBe(1);

    // A drag from 260 down to 200 passes through many widths that fit the same layout.
    itemCommits = 0;
    for (let width = 256; width >= 200; width -= 4) {
      await resizeTo(width);
    }
    const commitsWithinOneLayout = itemCommits;
    expect(summaryText(container)).toBe(wideSummary);

    // Down to a width that only fits the values: the layout changes once, at the width that does it.
    itemCommits = 0;
    for (let width = 196; width >= 40; width -= 4) {
      await resizeTo(width);
    }
    const commitsAcrossLayouts = itemCommits;
    await expect.poll(() => summaryText(container)).toBe("31%");

    // The same width, reached by a fresh mount, shows the same summary.
    const fresh = mountResizable(renderItem(STATE_1), 40);
    await settle(fresh.container);
    expect(summaryText(fresh.container)).toBe(summaryText(container));
    expect(summaryMeterCount(container)).toBe(0);
    expect(summaryMeterCount(fresh.container)).toBe(0);

    // Back to a wide row: the item returns to the layout it started in.
    await resizeTo(260);
    await expect.poll(() => summaryText(container)).toBe(wideSummary);
    expect(summaryMeterCount(container)).toBe(1);

    // 15 four-pixel steps inside a layout, then 40 that cross a few: a commit per layout change,
    // not one per step.
    expect(commitsWithinOneLayout).toBeLessThanOrEqual(3);
    expect(commitsAcrossLayouts).toBeLessThanOrEqual(12);
  });

  it("shortens period labels before it drops them", async () => {
    const scoped = makeSource("22%");
    scoped.values[0]!.shortLabel = "weekly Opus";
    scoped.values[0]!.compactLabel = "wk";
    const state: UsageSidebarItemState = { kind: "summary", sources: [scoped], complete: true };
    const { container, resizeTo } = mountResizable(renderItem(state), 260);
    await settle(container);

    // Where each form stops fitting depends on the font, so narrow the row and record each one.
    const shown = [summaryText(container)];
    for (let width = 256; width >= 40; width -= 4) {
      await resizeTo(width);
      const text = summaryText(container);
      if (text !== shown.at(-1)) shown.push(text);
    }

    expect(shown).toEqual(["22% weekly Opus", "22% wk", "22%"]);
  });

  it("lays out new content for the row's width now, not the width it last changed a layout at", async () => {
    const threeValues: PinnedUsageSource = {
      ...makeSource("30%"),
      values: ["30%", "31%", "32%"].map((percent, index) =>
        Object.assign({}, makeSource(percent).values[0]!, { key: `claude:acct/${index}` }),
      ),
    };
    const THREE_VALUES_STATE: UsageSidebarItemState = {
      kind: "summary",
      sources: [threeValues],
      complete: true,
    };
    // Where three values stop fitting their labels depends on the font, so find it here: the widest
    // row, in steps of 20, that shows only their values.
    let narrowWidth = 260;
    for (; narrowWidth > 60; narrowWidth -= 20) {
      const probe = mountRow(renderItem(THREE_VALUES_STATE), narrowWidth);
      await settle(probe.container);
      if (!summaryText(probe.container).includes("5h")) break;
    }
    // The three labels fit the starting width, so staleness there and the width now differ.
    expect(narrowWidth).toBeLessThan(260);
    const fresh = mountRow(renderItem(THREE_VALUES_STATE), narrowWidth);
    await settle(fresh.container);
    expect(summaryText(fresh.container)).toBe("30%|31%|32%");

    // One value fits its labels at that width as at 260, so the row's shrink changes nothing.
    const { container, resizeTo, render } = mountResizable(renderItem(STATE_1), 260);
    await settle(container);
    expect(summaryMeterCount(container)).toBe(1);
    await resizeTo(narrowWidth);
    expect(summaryText(container)).toContain("31% 5h");
    // Its meter is still there, so the row never changed layout and holds the width it had at 260.
    expect(summaryMeterCount(container)).toBe(1);

    // Three values do not fit their labels at that width: only their values do.
    render(renderItem(THREE_VALUES_STATE));
    await expect.poll(() => summaryText(container)).toContain("32%");
    await settle(container);
    expect(summaryText(container)).toBe(summaryText(fresh.container));
  });
});

describe("UsageSidebarRoot measurement cache across remounts", () => {
  it("reuses cached measurements across child remounts and nested UsageSidebarRoot with zero skeleton flash", async () => {
    function RemountableUsage({
      slot,
      typographyKey = "14:system",
    }: {
      slot: "phone" | "footer" | "hidden";
      typographyKey?: string;
    }) {
      return (
        <UsageSidebarRoot>
          <View style={WIDTH_244}>
            {slot === "phone" ? (
              <UsageItemButton
                key="phone-usage"
                label="Usage"
                state={STATE_1}
                errorLabel="Error"
                onPress={NOOP}
                typographyKey={typographyKey}
              />
            ) : null}
            {slot === "footer" ? (
              <UsageSidebarRoot>
                <UsageItemButton
                  key="footer-usage"
                  label="Usage"
                  state={STATE_1}
                  errorLabel="Error"
                  onPress={NOOP}
                  typographyKey={typographyKey}
                />
              </UsageSidebarRoot>
            ) : null}
          </View>
        </UsageSidebarRoot>
      );
    }

    const { container, render } = mountRow(<RemountableUsage slot="phone" />, 260);
    await expect
      .poll(() =>
        container.querySelector('[data-testid="sidebar-usage"]')?.getAttribute("aria-busy"),
      )
      .toBe("false");
    await expect
      .poll(() => container.querySelectorAll('[data-testid="sidebar-usage-measure"]').length)
      .toBe(0);

    // Unmount phone UsageItemButton completely (simulating fold/unfold transition).
    render(<RemountableUsage slot="hidden" />);
    expect(container.querySelector('[data-testid="sidebar-usage"]')).toBeNull();

    // Remount inside a nested UsageSidebarRoot (matching PhoneSidebarChrome -> SidebarFooter):
    // frame 1 must immediately show populated usage text with zero skeleton and zero measure copies.
    render(<RemountableUsage slot="footer" />);
    const trigger = container.querySelector<HTMLElement>('[data-testid="sidebar-usage"]')!;
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute("aria-busy")).toBe("false");
    expect(container.querySelector('[data-testid="sidebar-usage-skeleton"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-usage-measure"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="sidebar-usage-pinned-value"]')?.textContent,
    ).toContain("31%");

    // Changing typographyKey (same invalidation axis as fontScale) misses the cache on remount,
    // mounts hidden measurement copies, and settles cleanly once measured.
    render(<RemountableUsage slot="hidden" />);
    render(<RemountableUsage slot="footer" typographyKey="18:mono" />);
    expect(
      container.querySelector('[data-testid="sidebar-usage"]')?.getAttribute("aria-busy"),
    ).toBe("true");
    expect(container.querySelector('[data-testid="sidebar-usage-measure"]')).not.toBeNull();
    await expect
      .poll(() =>
        container.querySelector('[data-testid="sidebar-usage"]')?.getAttribute("aria-busy"),
      )
      .toBe("false");
    await expect
      .poll(() => container.querySelectorAll('[data-testid="sidebar-usage-measure"]').length)
      .toBe(0);
  });

  it("isolates measurement caches across independent UsageSidebarRoot instances", async () => {
    const first = mountRow(
      <UsageSidebarRoot>
        <View style={WIDTH_244}>
          <UsageItemButton
            label="Usage"
            state={STATE_1}
            errorLabel="Error"
            onPress={NOOP}
            typographyKey="14:system"
          />
        </View>
      </UsageSidebarRoot>,
      260,
    );
    await expect
      .poll(() =>
        first.container.querySelector('[data-testid="sidebar-usage"]')?.getAttribute("aria-busy"),
      )
      .toBe("false");

    // A separate UsageSidebarRoot starts unmeasured (no global leakage across instances).
    const second = mountRow(
      <UsageSidebarRoot>
        <View style={WIDTH_244}>
          <UsageItemButton
            label="Usage"
            state={STATE_1}
            errorLabel="Error"
            onPress={NOOP}
            typographyKey="14:system"
          />
        </View>
      </UsageSidebarRoot>,
      260,
    );
    expect(
      second.container.querySelector('[data-testid="sidebar-usage"]')?.getAttribute("aria-busy"),
    ).toBe("true");
  });
});
