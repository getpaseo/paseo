import AsyncStorage from "@react-native-async-storage/async-storage";
import React, { act, useCallback } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { AddHostProvider } from "@/hosts/add-host";
import { defaultHostAppearance } from "@/hosts/appearance";
import { HostChooserModal, useHostChooser } from "@/hosts/host-chooser";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { installWebFocusModality } from "@/styles/web-focus-modality";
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

const chosenHosts: string[] = [];

function recordChosenHost(serverId: string): void {
  chosenHosts.push(serverId);
}

function Harness({ onChooseHost }: { onChooseHost: (serverId: string) => void }) {
  const chooseHost = useHostChooser();
  const handleOpen = useCallback(
    () =>
      chooseHost({
        title: "Choose host",
        onChooseHost,
      }),
    [chooseHost, onChooseHost],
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

describe("HostChooserModal combobox ARIA and focus modality", () => {
  let queryClient: QueryClient;
  let uninstallModality: () => void;

  beforeEach(async () => {
    chosenHosts.length = 0;
    uninstallModality = installWebFocusModality();
    await AsyncStorage.setItem(E2E_STORAGE_KEY, "1");
    await AsyncStorage.setItem(
      REGISTRY_STORAGE_KEY,
      JSON.stringify([
        makeHostProfile("srv_host_1", "MacBook Pro", 6791),
        makeHostProfile("srv_host_2", "Linux Devbox", 6792),
      ]),
    );
    await getHostRuntimeStore().boot();
    expect(getHostRuntimeStore().getHosts()).toHaveLength(2);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(async () => {
    cleanup();
    queryClient.clear();
    uninstallModality();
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
});
