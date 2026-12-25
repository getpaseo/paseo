import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { test, expect, type Page } from "../support/fixtures";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import {
  clearModelSearchWithEscape,
  clickModelRowWhileProviderOpens,
  closeModelPicker,
  expectModelListScrollKeepsSearchFocused,
  expectSearchProfilesAtTop,
  expectModelSearchEmptyState,
  expectModelPickerHeight,
  expectModelPickerWidth,
  expectModelSearchResult,
  expectPinnedProfilesHidden,
  openModelPicker,
  readModelPickerHeight,
  readModelPickerWidth,
  searchAllModels,
  seedAgentProfiles,
  seedModelProvider,
  expectSearchResultsVirtualized,
} from "../support/helpers/agent-profiles";
import {
  blurComposerInput,
  expectComposerFocused,
  expectComposerVisible,
} from "../support/helpers/composer";
import { openGlobalNewWorkspaceComposer } from "../support/helpers/new-workspace";
import { clickNewChat, clickNewTerminal, gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import { waitForSettledPosition } from "../support/helpers/sheet-layout";

const MOCK_PROVIDER_LABEL = "Mock Load Test";

// Its fast model deliberately carries the same label as the mock provider's, so
// the only thing telling the two result rows apart is the provider name.
const STUDIO = {
  id: "mock-studio",
  label: "Mock Studio",
  models: [
    { id: "studio-fast", label: "Ten second stream", description: "Studio quick pass" },
    { id: "studio-deep", label: "Studio deep think", description: "Studio long pass" },
  ],
};

// The cross-provider search lives on the picker's root view, and a profile is
// what keeps the picker opening there.
const ROOT_VIEW_PROFILE = {
  id: "agent_profile_e2e_search_root",
  name: "Search anchor",
  provider: "mock",
};

const LARGE_CATALOG_SIZE = 200;
const LARGE_CATALOG = {
  id: "mock-bulk",
  label: "Mock Bulk",
  models: Array.from({ length: LARGE_CATALOG_SIZE }, (_, index) => ({
    id: `bulk-${index}`,
    label: `Bulk model ${index}`,
    description: `Bulk search result ${index}`,
  })),
};

test.describe("Cross-provider model search", () => {
  test("one query reaches every provider and names each result's provider", async ({ page }) => {
    const provider = await seedModelProvider(STUDIO);
    const profile = await seedAgentProfiles([ROOT_VIEW_PROFILE]);
    const workspace = await seedWorkspace({ repoPrefix: "model-search-providers-" });

    try {
      await test.step("open a draft composer that can reach every provider", async () => {
        await gotoWorkspace(page, workspace.workspaceId);
        await clickNewChat(page);
        await expectComposerVisible(page);
        await openModelPicker(page);
      });
      const restingWidth = await readModelPickerWidth(page);

      await test.step("one query returns the same model label from two providers", async () => {
        await searchAllModels(page, "ten second stream");
        await expectModelSearchResult(page, {
          provider: "mock",
          modelId: "ten-second-stream",
          modelLabel: "Ten second stream",
          providerLabel: MOCK_PROVIDER_LABEL,
        });
        await expectModelSearchResult(page, {
          provider: STUDIO.id,
          modelId: "studio-fast",
          modelLabel: "Ten second stream",
          providerLabel: STUDIO.label,
        });
        await expectModelPickerWidth(page, restingWidth);
      });

      await test.step("searching by provider name reaches that provider's own models", async () => {
        await searchAllModels(page, "studio deep");
        await expectModelSearchResult(page, {
          provider: STUDIO.id,
          modelId: "studio-deep",
          modelLabel: "Studio deep think",
          providerLabel: STUDIO.label,
        });
      });

      await test.step("results replace the Profiles list", async () => {
        await expectPinnedProfilesHidden(page);
      });

      // Search falls back to subsequence matching, so "no matches" needs letters
      // that cannot be picked out of a model label or description in order.
      await test.step("a query with no matches repeats the query back", async () => {
        await searchAllModels(page, "zzz");
        await expectModelSearchEmptyState(page, "zzz");
      });

      await test.step("Escape clears the query before it closes the picker", async () => {
        await clearModelSearchWithEscape(page);
        await closeModelPicker(page);
      });
    } finally {
      await workspace.cleanup();
      await profile.restore();
      await provider.restore();
    }
  });

  test("desktop search keeps its frame stable and virtualizes a host-wide catalog", async ({
    page,
  }) => {
    const provider = await seedModelProvider(LARGE_CATALOG);
    const profile = await seedAgentProfiles([ROOT_VIEW_PROFILE]);
    const workspace = await seedWorkspace({ repoPrefix: "model-search-large-catalog-" });

    try {
      await test.step("open the host-wide model picker", async () => {
        await gotoWorkspace(page, workspace.workspaceId);
        await clickNewChat(page);
        await expectComposerVisible(page);
        await openModelPicker(page);
      });

      const restingHeight = await readModelPickerHeight(page);
      const restingWidth = await readModelPickerWidth(page);

      await test.step("a broad query renders only the visible result window and scrolls without leaving search", async () => {
        await searchAllModels(page, "bulk model");
        await expectSearchResultsVirtualized(page, {
          provider: LARGE_CATALOG.id,
          total: LARGE_CATALOG_SIZE,
        });
        await expectModelListScrollKeepsSearchFocused(page);
        await expectModelPickerHeight(page, restingHeight);
        await expectModelPickerWidth(page, restingWidth);
      });

      await test.step("a new query opens at the top, with the Profiles heading above the matching profile", async () => {
        // "search" matches the profile's name and every bulk model's description.
        await searchAllModels(page, "search");
        await expectSearchProfilesAtTop(page, ROOT_VIEW_PROFILE.id);
      });

      await test.step("narrowing to one result does not resize the picker", async () => {
        await searchAllModels(page, "bulk model 199");
        await expectModelSearchResult(page, {
          provider: LARGE_CATALOG.id,
          modelId: "bulk-199",
          modelLabel: "Bulk model 199",
          providerLabel: LARGE_CATALOG.label,
        });
        await expectModelPickerHeight(page, restingHeight);
        await expectModelPickerWidth(page, restingWidth);
      });

      await test.step("ArrowUp wraps to the end of a virtualized catalog and Enter selects it", async () => {
        await searchAllModels(page, "bulk model");
        await page.keyboard.press("ArrowUp");
        // Tie-broken lexicographically by modelLabel, so "Bulk model 99" sits at the bottom.
        const lastRow = page
          .getByTestId("combobox-desktop-container")
          .getByTestId(`model-row-${LARGE_CATALOG.id}-bulk-99`);
        await expect(lastRow).toBeVisible();
        await expect(lastRow).toHaveAttribute("data-active", "true");
        await page.keyboard.press("Enter");
        await expect(page.getByTestId("combobox-desktop-container")).toHaveCount(0);
        await expect(
          page.getByTestId("combined-model-selector").filter({ visible: true }).first(),
        ).toContainText("Bulk model 99");
      });
    } finally {
      await workspace.cleanup();
      await profile.restore();
      await provider.restore();
    }
  });

  test("arrow keys move between the rail, the model list, and search results in the composer", async ({
    page,
  }) => {
    const provider = await seedModelProvider(STUDIO);
    const profile = await seedAgentProfiles([
      {
        id: "agent_profile_e2e_arrows",
        name: "Arrow Profile",
        provider: STUDIO.id,
        model: "studio-fast",
      },
    ]);
    const workspace = await seedWorkspace({ repoPrefix: "model-picker-arrows-" });

    try {
      await test.step("open the composer model picker", async () => {
        await gotoWorkspace(page, workspace.workspaceId);
        await clickNewChat(page);
        await expectComposerVisible(page);
        await openModelPicker(page);
      });

      const viewport = page.getByTestId("combobox-desktop-container");
      const trigger = page.getByTestId("combined-model-selector").filter({ visible: true }).first();
      const profileRow = viewport.getByTestId("model-profile-row-agent_profile_e2e_arrows");
      const profilesRailRow = viewport.getByTestId("model-picker-rail-profiles");
      const studioProviderRow = viewport.getByTestId(`model-provider-${STUDIO.id}`);

      await test.step("ArrowLeft moves to the rail, ArrowDown opens each entry, ArrowRight enters its list", async () => {
        await page.keyboard.press("ArrowLeft");
        // The rail opens what it lands on, so ArrowUp from any provider reaches Profiles.
        for (let step = 0; step < 10; step += 1) {
          if ((await profilesRailRow.getAttribute("data-active")) === "true") break;
          await page.keyboard.press("ArrowUp");
        }
        await expect(profilesRailRow).toHaveAttribute("data-active", "true");
        await expect(profileRow).toBeVisible();

        // Step down until Mock Studio is open (provider order can vary across environments).
        for (let step = 0; step < 10; step += 1) {
          if ((await studioProviderRow.getAttribute("data-active")) === "true") break;
          await page.keyboard.press("ArrowDown");
        }
        await expect(studioProviderRow).toHaveAttribute("data-active", "true");
        await expect(viewport.getByTestId(`model-row-${STUDIO.id}-studio-fast`)).toBeVisible();

        await page.keyboard.press("ArrowRight");
        await expect(viewport.getByTestId(`model-row-${STUDIO.id}-studio-fast`)).toHaveAttribute(
          "data-active",
          "true",
        );
        await page.keyboard.press("ArrowLeft");
        await expect(
          viewport.locator('[data-testid^="model-row-"][data-active="true"]'),
        ).toHaveCount(0);
      });

      await test.step("Enter moves from the rail into the list and ArrowDown + Enter selects a model", async () => {
        await page.keyboard.press("Enter");
        const deepRow = viewport.getByTestId(`model-row-${STUDIO.id}-studio-deep`);
        await expect(deepRow).toBeVisible();

        for (let step = 0; step < 5; step += 1) {
          if ((await deepRow.getAttribute("data-active")) === "true") break;
          await page.keyboard.press("ArrowDown");
        }
        await expect(deepRow).toHaveAttribute("data-active", "true");

        await page.keyboard.press("Enter");
        await expect(viewport).toHaveCount(0);
        await expect(trigger).toContainText("Studio deep think");
        await expectComposerFocused(page);
      });

      await test.step("typing filters results while arrow keys select across search matches", async () => {
        await openModelPicker(page);
        await searchAllModels(page, "ten second stream");
        const studioFast = viewport.getByTestId(`model-row-${STUDIO.id}-studio-fast`);
        const mockFast = viewport.getByTestId("model-row-mock-ten-second-stream");
        await expect(studioFast).toBeVisible();
        await expect(mockFast).toBeVisible();

        // The profile matches too, and which provider's row follows it depends on provider order.
        await expect(profileRow).toHaveAttribute("data-active", "true");
        for (let step = 0; step < 2; step += 1) {
          await page.keyboard.press("ArrowDown");
          if ((await mockFast.getAttribute("data-active")) === "true") break;
        }
        await expect(mockFast).toHaveAttribute("data-active", "true");
        await page.keyboard.press("Enter");
        await expect(viewport).toHaveCount(0);
        await expect(trigger).toContainText("Ten second stream");
        await expectComposerFocused(page);
      });

      await test.step("a press on a model row selects it while the provider list is still opening", async () => {
        await openModelPicker(page);
        await clickModelRowWhileProviderOpens(page, {
          provider: "mock",
          modelLabel: "One minute stream",
          otherProvider: STUDIO.id,
        });
        await expect(viewport).toHaveCount(0);
        await expect(trigger).toContainText("One minute stream");
        await expectComposerFocused(page);
      });

      await test.step("Enter on the active profile row applies it", async () => {
        await openModelPicker(page);
        await page.keyboard.press("ArrowLeft");
        for (let step = 0; step < 10; step += 1) {
          if ((await profilesRailRow.getAttribute("data-active")) === "true") break;
          await page.keyboard.press("ArrowUp");
        }
        await page.keyboard.press("ArrowRight");
        await expect(profileRow).toHaveAttribute("data-active", "true");
        await page.keyboard.press("Enter");
        await expect(viewport).toHaveCount(0);
        await expect(trigger).toContainText("Ten second stream");
        await expectComposerFocused(page);
      });

      await test.step("the compact drawer opens a new agent's Profiles above Model on Home and keeps provider headers stable on collapse", async () => {
        await page.setViewportSize({ width: 390, height: 800 });
        await page.getByTestId("combined-model-selector").filter({ visible: true }).first().click();
        const profilesToggle = page.getByTestId("agent-controls-profiles");
        const profilesList = page.getByTestId("agent-controls-profiles-list");
        const modelRowButton = page.getByTestId("agent-controls-model");
        await expect(profilesToggle).toBeVisible();
        await expect(profilesList).toBeVisible();
        await profilesToggle.click();
        await expect(profilesList).toHaveCount(0);
        await waitForSettledPosition(profilesToggle);
        const profilesBox = await profilesToggle.boundingBox();
        const modelBox = await modelRowButton.boundingBox();
        expect(profilesBox && modelBox && profilesBox.y < modelBox.y).toBe(true);

        // Open Model: Profiles is extracted onto Home, and provider headers keep exact geometry when collapsed.
        await modelRowButton.click();
        await expect(page.getByTestId("compact-model-list")).toBeVisible();
        await expect(page.getByTestId("model-picker-rail-profiles")).toHaveCount(0);
        const expandedHeader = page.locator('[data-testid^="model-provider-section-"]').first();
        const expandedBox = await expandedHeader.boundingBox();
        const expandedProviderId = (await expandedHeader.getAttribute("data-testid"))?.replace(
          "model-provider-section-",
          "",
        );
        await expandedHeader.click();
        await expect(page.getByTestId("compact-model-list")).toHaveCount(0);
        const collapsedHeader = page.getByTestId(`model-provider-${expandedProviderId}`);
        const collapsedBox = await collapsedHeader.boundingBox();
        expect(expandedBox && collapsedBox).toBeTruthy();
        expect(Math.abs(expandedBox!.y - collapsedBox!.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(expandedBox!.height - collapsedBox!.height)).toBeLessThanOrEqual(1);

        // Search dock matches the collapsed provider card's outer rails, height, and text rail.
        const searchContainer = page.getByTestId("model-search-all-input-container");
        const searchInput = page.getByTestId("model-search-all-input");
        const searchBox = await searchContainer.boundingBox();
        const searchInputBox = await searchInput.boundingBox();
        const collapsedCardBox = await readCollapsedCardGeometry(collapsedHeader);
        expect(searchBox && searchInputBox && collapsedCardBox).toBeTruthy();
        expect(Math.abs(searchBox!.x - collapsedCardBox!.cardX)).toBeLessThanOrEqual(1);
        expect(Math.abs(searchBox!.width - collapsedCardBox!.cardWidth)).toBeLessThanOrEqual(1);
        expect(Math.abs(searchBox!.height - collapsedCardBox!.cardHeight)).toBeLessThanOrEqual(1);
        expect(Math.abs(searchInputBox!.x - collapsedCardBox!.labelX)).toBeLessThanOrEqual(2);

        // Return Home, expand Profiles in place, and apply the profile.
        await page.getByTestId("sheet-header-back").click();
        await expect(profilesList).toHaveCount(0);
        await profilesToggle.click();
        const sheetProfileRow = page.getByTestId("model-profile-row-agent_profile_e2e_arrows");
        await expect(sheetProfileRow).toBeVisible();
        await sheetProfileRow.click();
        await expect(sheetProfileRow).toHaveCount(0);
        await expect(page.getByTestId("agent-controls-model-sheet")).not.toBeInViewport();
      });
    } finally {
      await workspace.cleanup();
      await profile.restore();
      await provider.restore();
    }
  });

  test("choosing a model restores composer focus in workspace drafts and New Workspace", async ({
    page,
  }) => {
    const provider = await seedModelProvider(STUDIO);
    const workspace = await seedWorkspace({ repoPrefix: "model-picker-focus-" });

    try {
      await test.step("clicking a model after blurring the workspace draft returns focus to the composer", async () => {
        await gotoWorkspace(page, workspace.workspaceId);
        await clickNewChat(page);
        await expectComposerVisible(page);
        await blurComposerInput(page);
        await openModelPicker(page);
        const viewport = page.getByTestId("combobox-desktop-container");
        await viewport.getByTestId(`model-provider-${STUDIO.id}`).click();
        await viewport.getByTestId(`model-row-${STUDIO.id}-studio-deep`).click();
        await expect(viewport).toHaveCount(0);
        await expectComposerFocused(page);
      });

      await test.step("clicking a model on the New Workspace screen returns focus to the composer", async () => {
        await openGlobalNewWorkspaceComposer(page);
        await expectComposerVisible(page);
        await blurComposerInput(page);
        await openModelPicker(page);
        const viewport = page.getByTestId("combobox-desktop-container");
        await viewport.getByTestId(`model-provider-${STUDIO.id}`).click();
        await viewport.getByTestId(`model-row-${STUDIO.id}-studio-fast`).click();
        await expect(viewport).toHaveCount(0);
        await expectComposerFocused(page);
      });
    } finally {
      await workspace.cleanup();
      await provider.restore();
    }
  });

  test("reopening a deep selected model lands at its scroll offset on the first paint on desktop and mobile", async ({
    page,
  }) => {
    const provider = await seedModelProvider(LARGE_CATALOG);
    const workspace = await seedWorkspace({ repoPrefix: "model-picker-initial-scroll-" });

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await clickNewChat(page);
      await expectComposerVisible(page);

      // Select a model deep in the 200-item catalog.
      await openModelPicker(page);
      await searchAllModels(page, "bulk model 80");
      await page
        .getByTestId("combobox-desktop-container")
        .getByTestId(`model-row-${LARGE_CATALOG.id}-bulk-80`)
        .click();
      await expect(page.getByTestId("combobox-desktop-container")).toHaveCount(0);

      await test.step("desktop opens directly at the selected row without flashing scrollTop 0", async () => {
        await startScrollSampling(page, "model-picker-model-list");
        await page.getByTestId("combined-model-selector").filter({ visible: true }).first().click();
        const samples = await readScrollSamples(page, "model-picker-model-list");
        expect(samples[0]).toBeGreaterThan(0);
        await expect(
          page
            .getByTestId("combobox-desktop-container")
            .getByTestId(`model-row-${LARGE_CATALOG.id}-bulk-80`),
        ).toBeInViewport();
        await closeModelPicker(page);
      });

      await test.step("mobile opens directly at the selected row without flashing scrollTop 0", async () => {
        await page.setViewportSize({ width: 390, height: 800 });
        await page.getByTestId("combined-model-selector").filter({ visible: true }).first().click();
        await expect(page.getByTestId("agent-controls-model")).toBeVisible();
        await startScrollSampling(page, "compact-model-list");
        await page.getByTestId("agent-controls-model").click();
        const samples = await readScrollSamples(page, "compact-model-list");
        expect(samples[0]).toBeGreaterThan(0);
        const listBox = await page.getByTestId("compact-model-list").boundingBox();
        const rowBox = await page
          .getByTestId(`model-row-${LARGE_CATALOG.id}-bulk-80`)
          .boundingBox();
        expect(listBox && rowBox).toBeTruthy();
        expect(rowBox!.y).toBeGreaterThanOrEqual(listBox!.y - 1);
        expect(rowBox!.y + rowBox!.height).toBeLessThanOrEqual(listBox!.y + listBox!.height + 1);
      });
    } finally {
      await workspace.cleanup();
      await provider.restore();
    }
  });

  test("compact single-provider picker keeps its header fixed and scrolls to the last model row", async ({
    page,
  }) => {
    const extraModels = Array.from({ length: 24 }, (_, index) => ({
      id: `extra-scroll-${String(index).padStart(2, "0")}`,
      label: `Extra scroll model ${String(index).padStart(2, "0")}`,
      description: `Extra row ${index}`,
    }));
    const client = await connectDaemonClient<DaemonClient>({
      clientIdPrefix: "single-provider-scroll",
    });
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "single-provider-scroll-",
      title: "Single provider scroll",
      model: "ten-second-stream",
      modeId: "load-test",
    });

    try {
      await client.patchDaemonConfig({
        providers: {
          mock: {
            additionalModels: extraModels,
          },
        },
      });
      await page.setViewportSize({ width: 390, height: 800 });
      await openAgentRoute(page, workspace);
      await expectComposerVisible(page);
      await page.getByTestId("combined-model-selector").filter({ visible: true }).first().click();
      await expect(page.getByTestId("agent-controls-model")).toBeVisible();
      await page.getByTestId("agent-controls-model").click();

      const list = page.getByTestId("compact-model-list");
      await expect(list).toBeVisible();
      const header = page.getByTestId("model-provider-section-mock");
      await expect(header).toBeVisible();
      const headerBox = await header.boundingBox();
      expect(headerBox).toBeTruthy();
      expect(headerBox!.height).toBeGreaterThanOrEqual(16);

      // Scroll to the bottom of the lone provider's list and confirm the final row is fully in view.
      await list.evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
      const lastRow = page.getByTestId("model-row-mock-extra-scroll-23");
      await expect(lastRow).toBeVisible();
      const listBox = await list.boundingBox();
      const lastRowBox = await lastRow.boundingBox();
      expect(listBox && lastRowBox).toBeTruthy();
      expect(lastRowBox!.y + lastRowBox!.height).toBeLessThanOrEqual(
        listBox!.y + listBox!.height + 1,
      );
      await lastRow.click();
      await expect(page.getByTestId("agent-controls-model")).toContainText("Extra scroll model 23");
    } finally {
      await client
        .patchDaemonConfig({
          providers: {
            mock: {
              additionalModels: [],
            },
          },
        })
        .catch(() => undefined);
      await client.close().catch(() => undefined);
      await workspace.cleanup();
    }
  });
});

async function readCollapsedCardGeometry(collapsedHeader: ReturnType<Page["getByTestId"]>) {
  return collapsedHeader.evaluate((node) => {
    // Walk up from the press overlay to the SettingsCard container (2px taller for borders).
    const header = node.parentElement;
    const card = header?.parentElement?.parentElement;
    const rect = card?.getBoundingClientRect();
    const label = header?.querySelector('[dir="auto"]');
    const labelRect = label?.getBoundingClientRect();
    return rect && labelRect
      ? {
          cardX: rect.x,
          cardWidth: rect.width,
          cardHeight: rect.height,
          labelX: labelRect.x,
        }
      : null;
  });
}

async function startScrollSampling(page: Page, listTestId: string): Promise<void> {
  await page.evaluate((testId) => {
    const samples: number[] = [];
    const win = window as unknown as {
      __scrollSamples?: number[];
      __scrollObserver?: MutationObserver;
    };
    win.__scrollObserver?.disconnect();
    win.__scrollSamples = samples;
    const capture = (el: Element) => {
      samples.push(el.scrollTop);
      let remaining = 4;
      const tick = () => {
        const current = document.querySelector(`[data-testid="${testId}"]`);
        if (current) samples.push(current.scrollTop);
        remaining -= 1;
        if (remaining > 0) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    };
    const observer = new MutationObserver(() => {
      const el = document.querySelector(`[data-testid="${testId}"]`);
      if (!el) return;
      observer.disconnect();
      capture(el);
    });
    win.__scrollObserver = observer;
    observer.observe(document.body, { childList: true, subtree: true });
  }, listTestId);
}

async function readScrollSamples(page: Page, listTestId: string): Promise<number[]> {
  await expect(page.getByTestId(listTestId)).toBeVisible({ timeout: 10_000 });
  const readSamples = () =>
    page.evaluate(
      () => (window as unknown as { __scrollSamples?: number[] }).__scrollSamples ?? [],
    );
  await expect.poll(async () => (await readSamples()).length).toBeGreaterThanOrEqual(2);
  return readSamples();
}

async function setRuntimeCatalog(client: DaemonClient, count: number, cwd: string) {
  await client.patchDaemonConfig({
    providers: {
      gemini: {
        extends: "acp",
        label: "Catalog provider",
        enabled: true,
        command: [
          process.execPath,
          path.resolve(__dirname, "../support/fixtures/catalog-acp.cjs"),
          String(count),
        ],
      },
    },
  });
  await expect
    .poll(
      async () =>
        (await client.getProvidersSnapshot({ cwd })).entries.find(
          (entry) => entry.provider === "gemini",
        )?.status,
      { timeout: 30_000 },
    )
    .toBe("ready");
}
async function reloadSavedDraft(page: Page) {
  await page.evaluate(() =>
    localStorage.setItem(
      "@paseo:e2e-disable-default-seed-once",
      localStorage.getItem("@paseo:e2e-seed-nonce")!,
    ),
  );
  await page.reload();
  await expectComposerVisible(page);
}
async function expectOneCatalogChoice(page: Page, label: string) {
  await openModelPicker(page);
  await searchAllModels(page, label);
  await expect(page.getByTestId("model-row-gemini-gemini-3.5-flash")).toHaveCount(1);
  await closeModelPicker(page);
}

async function configureModelOverride(client: DaemonClient, cwd: string) {
  await client.patchDaemonConfig({
    providers: {
      gemini: {
        additionalModels: [{ id: "gemini-3.5-flash", label: "Configured model", isDefault: true }],
      },
    },
  });
  await expect
    .poll(
      async () =>
        (await client.getProvidersSnapshot({ cwd: cwd })).entries.find(
          (entry) => entry.provider === "gemini",
        )?.models,
      { timeout: 30_000 },
    )
    .toMatchObject([{ id: "gemini-3.5-flash", label: "Configured model", isDefault: true }]);
}

const catalogTest = test.extend<{ catalogClient: DaemonClient }>({
  catalogClient: async ({ e2eWorker }, provide) => {
    void e2eWorker;
    const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "catalog-models" });
    try {
      await provide(client);
    } finally {
      try {
        await client.patchDaemonConfig({ removeProviders: ["gemini"] });
      } finally {
        await client.close();
      }
    }
  },
});

catalogTest(
  "New Agent and saved drafts stay usable with repeated runtime model rows",
  async ({ page, withWorkspace, catalogClient: client }, testInfo) => {
    const workspace = await withWorkspace({ prefix: "catalog-models-" });
    await test.step("open a draft with a one-row runtime catalog", async () => {
      await setRuntimeCatalog(client, 1, workspace.repoPath);
      await gotoWorkspace(page, workspace.workspaceId);
      await clickNewChat(page);
      await expectComposerVisible(page);
    });
    await test.step("open New Agent after the provider publishes repeated model rows", async () => {
      await clickNewTerminal(page);
      await setRuntimeCatalog(client, 2, workspace.repoPath);
      await clickNewChat(page);
      await expectComposerVisible(page);
      await expectOneCatalogChoice(page, "Gemini 3.5 Flash");
      await page.screenshot({ path: testInfo.outputPath("duplicate-catalog-draft.png") });
    });
    await test.step("reopen the saved draft with the same catalog", async () => {
      await reloadSavedDraft(page);
      await expectOneCatalogChoice(page, "Gemini 3.5 Flash");
    });
    await test.step("retain configured model overrides when runtime IDs repeat", async () => {
      await configureModelOverride(client, workspace.repoPath);
      await reloadSavedDraft(page);
      await expectOneCatalogChoice(page, "Configured model");
    });
  },
);
