import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { AssistantForkMenu } from "./assistant-fork-menu";

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function renderForkMenu(
  onFork: (target: "tab" | "workspace") => Promise<void> | void,
  testID = "assistant-fork-menu",
) {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => {
    root?.render(
      <ViewportProvider>
        <CoreRegistriesProvider>
          <AssistantForkMenu onFork={onFork} testID={testID} />
        </CoreRegistriesProvider>
      </ViewportProvider>,
    );
  });
}

describe("AssistantForkMenu", () => {
  it("lazy-mounts menu content on trigger press, locks while pending, and unmounts on close", async () => {
    let resolveFork: (() => void) | null = null;
    const onFork = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveFork = resolve;
        }),
    );

    renderForkMenu(onFork);

    const trigger = document.querySelector<HTMLElement>(
      '[data-testid="assistant-fork-menu-trigger"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[data-testid="assistant-fork-menu-content"]')).toBeNull();

    // Opening mounts the anchored popover without replacing the trigger element.
    act(() => trigger!.click());
    await expect
      .poll(() => document.querySelector('[data-testid="assistant-fork-menu-content"]'))
      .not.toBeNull();
    expect(document.querySelector<HTMLElement>('[data-testid="assistant-fork-menu-trigger"]')).toBe(
      trigger,
    );
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");

    // Clicking the backdrop dismisses an idle menu cleanly.
    const idleBackdrop = document.querySelector<HTMLElement>(
      '[data-testid="assistant-fork-menu-content-backdrop"]',
    );
    expect(idleBackdrop).not.toBeNull();
    act(() => idleBackdrop!.click());
    await expect
      .poll(() => document.querySelector('[data-testid="assistant-fork-menu-content"]'))
      .toBeNull();
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");

    // Reopen and select an option: locks the menu open until onFork resolves.
    act(() => trigger!.click());
    await expect
      .poll(() => document.querySelector('[data-testid="assistant-fork-menu-content"]'))
      .not.toBeNull();

    const newTabItem = document.querySelector<HTMLElement>(
      '[data-testid="assistant-fork-menu-new-tab"]',
    );
    expect(newTabItem).not.toBeNull();
    act(() => newTabItem!.click());
    expect(onFork).toHaveBeenCalledWith("tab");

    const pendingBackdrop = document.querySelector<HTMLElement>(
      '[data-testid="assistant-fork-menu-content-backdrop"]',
    );
    expect(pendingBackdrop).not.toBeNull();
    act(() => pendingBackdrop!.click());
    expect(document.querySelector('[data-testid="assistant-fork-menu-content"]')).not.toBeNull();

    await act(async () => {
      resolveFork?.();
      await Promise.resolve();
    });

    await expect
      .poll(() => document.querySelector('[data-testid="assistant-fork-menu-content"]'))
      .toBeNull();
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
  });
});
