import AsyncStorage from "@react-native-async-storage/async-storage";
import React, { act, useCallback } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { AddHostProvider } from "@/hosts/add-host";
import { defaultHostAppearance } from "@/hosts/appearance";
import { HostChooserModal, useHostChooser } from "@/hosts/host-chooser";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type { HostProfile } from "@/types/host-connection";

const REGISTRY_STORAGE_KEY = "@paseo:daemon-registry";
const E2E_STORAGE_KEY = "@paseo:e2e";

function makeHostProfile(serverId: string, label: string, port: number): HostProfile {
  const endpoint = `127.0.0.1:${port}`;
  const connectionId = `direct:${endpoint}`;
  return {
    serverId,
    label,
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [
      {
        id: connectionId,
        type: "directTcp",
        endpoint,
      },
    ],
    preferredConnectionId: connectionId,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function findScrollableAncestor(element: HTMLElement | null): HTMLElement | null {
  let current = element?.parentElement ?? null;
  while (current) {
    const style = getComputedStyle(current);
    if (
      (style.overflowY === "auto" || style.overflowY === "scroll") &&
      current.scrollHeight > current.clientHeight
    ) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

const chosenHosts: string[] = [];
let dismissCount = 0;

function recordChosenHost(serverId: string): void {
  chosenHosts.push(serverId);
}

function recordDismiss(): void {
  dismissCount += 1;
}

function onlyHost1(host: HostProfile): boolean {
  return host.serverId === "srv_host_1";
}

function Harness({
  onChooseHost,
  onDismiss,
  filter,
  requireExplicitChoice,
}: {
  onChooseHost: (serverId: string) => void;
  onDismiss?: () => void;
  filter?: (host: HostProfile) => boolean;
  requireExplicitChoice?: boolean;
}) {
  const chooseHost = useHostChooser();
  const handleOpen = useCallback(
    () =>
      chooseHost({
        title: "Choose host",
        filter,
        requireExplicitChoice,
        onChooseHost,
        onDismiss,
      }),
    [chooseHost, filter, onChooseHost, onDismiss, requireExplicitChoice],
  );
  return (
    <>
      <button type="button" data-testid="open-host-chooser" onClick={handleOpen}>
        Open chooser
      </button>
      <HostChooserModal />
    </>
  );
}

describe("HostChooserModal combobox ARIA", () => {
  let queryClient: QueryClient;

  beforeAll(async () => {
    await AsyncStorage.setItem(E2E_STORAGE_KEY, "1");
    await AsyncStorage.setItem(
      REGISTRY_STORAGE_KEY,
      JSON.stringify([
        makeHostProfile("srv_host_1", "MacBook Pro", 6791),
        makeHostProfile("srv_host_2", "Linux Devbox", 6792),
        ...Array.from({ length: 18 }, (_, index) =>
          makeHostProfile(`srv_host_${index + 3}`, `Remote Box ${index + 3}`, 6793 + index),
        ),
      ]),
    );
    await getHostRuntimeStore().boot();
    expect(getHostRuntimeStore().getHosts()).toHaveLength(20);
  });

  beforeEach(() => {
    chosenHosts.length = 0;
    dismissCount = 0;
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  afterAll(async () => {
    await AsyncStorage.removeItem(E2E_STORAGE_KEY);
    await AsyncStorage.removeItem(REGISTRY_STORAGE_KEY);
    const store = getHostRuntimeStore();
    for (const host of Array.from(store.getHosts())) {
      await store.removeHost(host.serverId);
    }
  });

  it("exposes active host option on the focused search combobox via aria-activedescendant and keeps rows out of Tab order", async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <CoreRegistriesProvider>
          <AddHostProvider>
            <Harness onChooseHost={recordChosenHost} />
          </AddHostProvider>
        </CoreRegistriesProvider>
      </QueryClientProvider>,
    );

    const openBtn = document.querySelector<HTMLButtonElement>('[data-testid="open-host-chooser"]')!;
    act(() => {
      openBtn.click();
    });

    // Wait for modal mount and the 0ms input focus timer.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await nextFrame();

    const searchInput = document.querySelector<HTMLInputElement>(
      '[data-testid="host-chooser-search"]',
    );
    const listbox = document.querySelector<HTMLElement>('[role="listbox"]');
    const row1 = document.querySelector<HTMLElement>('[data-testid="host-chooser-row-srv_host_1"]');
    const row2 = document.querySelector<HTMLElement>('[data-testid="host-chooser-row-srv_host_2"]');

    expect(searchInput).not.toBeNull();
    expect(listbox).not.toBeNull();
    expect(row1).not.toBeNull();
    expect(row2).not.toBeNull();
    expect(document.activeElement).toBe(searchInput);

    expect(searchInput?.getAttribute("role")).toBe("combobox");
    expect(searchInput?.getAttribute("aria-expanded")).toBe("true");
    expect(searchInput?.getAttribute("aria-controls")).toBe(listbox?.id);
    expect(searchInput?.getAttribute("aria-activedescendant")).toBe(row1?.id);

    expect(row1?.getAttribute("role")).toBe("option");
    expect(row2?.getAttribute("role")).toBe("option");
    expect(row1?.getAttribute("tabindex")).toBe("-1");
    expect(row2?.getAttribute("tabindex")).toBe("-1");
    expect(row1?.getAttribute("aria-selected")).toBe("true");
    expect(row2?.getAttribute("aria-selected")).toBe("false");

    await userEvent.keyboard("{ArrowDown}");
    await nextFrame();

    expect(document.activeElement).toBe(searchInput);
    expect(searchInput?.getAttribute("aria-activedescendant")).toBe(row2?.id);
    expect(row1?.getAttribute("aria-selected")).toBe("false");
    expect(row2?.getAttribute("aria-selected")).toBe("true");

    // Moving past the bottom of the overflowing host list scrolls the active row into view.
    const scrollContainer = findScrollableAncestor(listbox);
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer!.scrollHeight).toBeGreaterThan(scrollContainer!.clientHeight);
    for (let step = 1; step < 15; step += 1) {
      await userEvent.keyboard("{ArrowDown}");
    }
    await nextFrame();
    const row16 = document.querySelector<HTMLElement>(
      '[data-testid="host-chooser-row-srv_host_16"]',
    )!;
    const containerRect = scrollContainer!.getBoundingClientRect();
    const row16Rect = row16.getBoundingClientRect();
    expect(scrollContainer!.scrollTop).toBeGreaterThan(0);
    expect(row16Rect.bottom).toBeLessThanOrEqual(containerRect.bottom + 1);
    expect(row16Rect.top).toBeGreaterThanOrEqual(containerRect.top - 1);

    // Arrow up wraps cleanly back to row 2 if we move back to row 1 (index 1 = srv_host_2) before Enter.
    for (let step = 15; step > 1; step -= 1) {
      await userEvent.keyboard("{ArrowUp}");
    }
    await nextFrame();

    // Pressing Tab wraps cleanly on the search input without focusing any option row.
    await userEvent.tab();
    await nextFrame();
    expect(document.activeElement).not.toBe(row1);
    expect(document.activeElement).not.toBe(row2);
    expect(getComputedStyle(row1!).outlineStyle).toBe("none");
    expect(getComputedStyle(row2!).outlineStyle).toBe("none");

    await userEvent.keyboard("{Enter}");
    expect(chosenHosts).toEqual(["srv_host_2"]);
  });

  it("calls onDismiss on Escape without selecting a host, and does not call it on Enter selection", async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <CoreRegistriesProvider>
          <AddHostProvider>
            <Harness onChooseHost={recordChosenHost} onDismiss={recordDismiss} />
          </AddHostProvider>
        </CoreRegistriesProvider>
      </QueryClientProvider>,
    );

    const openBtn = document.querySelector<HTMLButtonElement>('[data-testid="open-host-chooser"]')!;
    act(() => {
      openBtn.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await nextFrame();

    await userEvent.keyboard("{Escape}");
    await nextFrame();

    expect(dismissCount).toBe(1);
    expect(chosenHosts).toEqual([]);
    expect(document.querySelector('[data-testid="host-chooser-search"]')).toBeNull();

    act(() => {
      openBtn.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await nextFrame();

    await userEvent.keyboard("{Enter}");
    await nextFrame();

    expect(chosenHosts).toEqual(["srv_host_1"]);
    expect(dismissCount).toBe(1);
  });

  it("opens the chooser modal for a single host when requireExplicitChoice is true", async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <CoreRegistriesProvider>
          <AddHostProvider>
            <Harness
              filter={onlyHost1}
              requireExplicitChoice
              onChooseHost={recordChosenHost}
              onDismiss={recordDismiss}
            />
          </AddHostProvider>
        </CoreRegistriesProvider>
      </QueryClientProvider>,
    );

    const openBtn = document.querySelector<HTMLButtonElement>('[data-testid="open-host-chooser"]')!;
    act(() => {
      openBtn.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await nextFrame();

    expect(chosenHosts).toEqual([]);
    expect(document.querySelector('[data-testid="host-chooser-row-srv_host_1"]')).not.toBeNull();

    await userEvent.keyboard("{Escape}");
    await nextFrame();
    expect(dismissCount).toBe(1);
    expect(chosenHosts).toEqual([]);
  });
});
