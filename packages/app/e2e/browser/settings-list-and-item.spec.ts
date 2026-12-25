import { expect, test } from "../support/fixtures";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { getServerId } from "../support/helpers/server-id";
import { chooseProviderAction } from "../support/helpers/provider-header";
import {
  gotoProviderPage,
  leaveProviderDetail,
  closeAddProvider,
  openAddProvider,
  openProviderDetail,
  openProviderRegistry,
} from "../support/helpers/settings";
import {
  PAGES_WINDOW,
  SPLIT_WINDOW,
  expectProviderBesideList,
  expectNoQuestions,
  expectProviderPageAlone,
  expectProvidersListAlone,
  openProviders,
  providerRows,
  providersTitleAction,
  selectSettingsSection,
} from "../support/helpers/settings-list-and-item";
import { buildProviderSettingsRoute } from "@/utils/host-routes";

const CLAUDE = { id: "claude", name: "Claude" };
const CODEX = { id: "codex", name: "Codex" };
const HALF_TYPED = "https://half-ty";

test.describe("a provider opened from the Providers list", () => {
  test("sits beside the list on a wide window and is one Back press from it", async ({ page }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    await expectProvidersListAlone(page);

    await openProviderDetail(page, CLAUDE.name);
    await expectProviderBesideList(page, CLAUDE);
    await openProviderDetail(page, CODEX.name);
    await expectProviderBesideList(page, CODEX);

    // Switching providers replaced the history step, so Back does not revisit Claude.
    await page.goBack();
    await expectProvidersListAlone(page);
    await page.goForward();
    await expectProviderBesideList(page, CODEX);

    await leaveProviderDetail(page);
    await expectProvidersListAlone(page);
  });

  test("closes from the Providers sidebar row without leaving a dead Back press", async ({
    page,
  }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    await openProviderDetail(page, CLAUDE.name);

    await selectSettingsSection(page, "providers");
    await expectProvidersListAlone(page);

    await page.goBack();
    await expect(page).not.toHaveURL(/\/providers(\/|$)/);
  });

  test("shows Add provider as its icon while the list is a column", async ({ page }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    const addProvider = providersTitleAction(page);
    await expect(addProvider).toHaveText("Add provider");

    await openProviderDetail(page, CLAUDE.name);
    await expectProviderBesideList(page, CLAUDE);
    await expect(addProvider).toHaveText("");
    await expect(addProvider).toHaveAccessibleName("Add provider");
    await addProvider.hover();
    await expect(page.getByRole("tooltip")).toHaveText("Add provider");
    await openAddProvider(page, "header");
    await closeAddProvider(page);

    await leaveProviderDetail(page);
    await expect(addProvider).toHaveText("Add provider");
  });

  test("reloads on its own URL beside the list", async ({ page }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    await gotoProviderPage(page, getServerId(), CLAUDE.id);
    await page.reload();
    await expectProviderBesideList(page, CLAUDE);

    await openProviderDetail(page, CODEX.name);
    await expectProviderBesideList(page, CODEX);
    await leaveProviderDetail(page);
    await expectProvidersListAlone(page);
  });

  test("keeps half-typed input when the window crosses the split width", async ({ page }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    await openProviderDetail(page, CLAUDE.name);
    const baseUrl = page.getByRole("textbox", { name: "Base URL", exact: true });
    await baseUrl.fill(HALF_TYPED);

    await test.step("narrower: the page takes the window", async () => {
      await page.setViewportSize(PAGES_WINDOW);
      await expectProviderPageAlone(page, CLAUDE);
      await expect(baseUrl).toHaveValue(HALF_TYPED);
    });

    await test.step("wider again: the list comes back beside it", async () => {
      await page.setViewportSize(SPLIT_WINDOW);
      await expectProviderBesideList(page, CLAUDE);
      await expect(baseUrl).toHaveValue(HALF_TYPED);
    });

    await test.step("a sheet the page's header opened keeps its input too", async () => {
      await chooseProviderAction(page, "Duplicate");
      const name = page
        .getByTestId("provider-instance-sheet")
        .getByRole("textbox", { name: "Name", exact: true });
      await name.fill("Wor");
      await page.setViewportSize(PAGES_WINDOW);
      await expect(name).toHaveValue("Wor");
      await page.setViewportSize(SPLIT_WINDOW);
      await expect(name).toHaveValue("Wor");
      await page.keyboard.press("Escape");
      await expect(name).toHaveCount(0);
    });

    await test.step("a sheet the list opened keeps its input too", async () => {
      await openProviderRegistry(page, "header");
      const search = page.getByRole("textbox", { name: "Search providers" });
      await search.fill("gro");
      await page.setViewportSize(PAGES_WINDOW);
      await expect(search).toHaveValue("gro");
      await page.setViewportSize(SPLIT_WINDOW);
      await expect(search).toHaveValue("gro");
      await closeAddProvider(page);
    });

    await test.step("the row under the list opens it beside an open provider", async () => {
      await openProviderRegistry(page, "list");
      await closeAddProvider(page);
    });
  });

  test("keeps input typed on a narrow window when the window widens", async ({ page }) => {
    await page.setViewportSize(PAGES_WINDOW);
    await openProviders(page);
    await openProviderDetail(page, CLAUDE.name);
    await expectProviderPageAlone(page, CLAUDE);
    const baseUrl = page.getByRole("textbox", { name: "Base URL", exact: true });
    await baseUrl.fill(HALF_TYPED);

    await page.setViewportSize(SPLIT_WINDOW);
    await expectProviderBesideList(page, CLAUDE);
    await expect(baseUrl).toHaveValue(HALF_TYPED);

    await page.goBack();
    await expectProvidersListAlone(page);
  });

  test("leaves the list scrolled where it was when a row far down is opened", async ({ page }) => {
    await page.setViewportSize({ width: SPLIT_WINDOW.width, height: 500 });
    await openProviders(page);
    const rows = providerRows(page);
    await expect(rows.first()).toBeInViewport();
    await expect(rows.last()).not.toBeInViewport();

    await rows.last().scrollIntoViewIfNeeded();
    await rows.last().click();
    await expect(page).toHaveURL(/\/providers\/[^/]+$/);
    await expect(rows.last()).toBeInViewport();
    await expect(rows.first()).not.toBeInViewport();

    await test.step("and when it is closed again", async () => {
      await leaveProviderDetail(page);
      await expectProvidersListAlone(page);
      await expect(rows.last()).toBeInViewport();
      await expect(rows.first()).not.toBeInViewport();
    });

    await test.step("and across a resize to a narrow window and back", async () => {
      await page.goForward();
      await expect(page).toHaveURL(/\/providers\/[^/]+$/);
      await page.setViewportSize({ width: PAGES_WINDOW.width, height: 500 });
      await expect(rows).toHaveCount(0);
      await page.setViewportSize({ width: SPLIT_WINDOW.width, height: 500 });
      await expect(rows.last()).toBeInViewport();
      await expect(rows.first()).not.toBeInViewport();
    });
  });

  test("replaces the list on a window too narrow for both", async ({ page }) => {
    await page.setViewportSize(PAGES_WINDOW);
    await openProviders(page);
    await openProviderDetail(page, CLAUDE.name);
    await expectProviderPageAlone(page, CLAUDE);
    await expectAppRoute(page, buildProviderSettingsRoute(getServerId(), CLAUDE.id));
    await leaveProviderDetail(page);
    await expectProvidersListAlone(page);
  });
});

test("the provider page does not ask before typed input is left", async ({ page }) => {
  await page.setViewportSize(SPLIT_WINDOW);
  await openProviders(page);
  await openProviderDetail(page, CLAUDE.name);
  const noQuestions = expectNoQuestions(page);
  await page.getByRole("textbox", { name: "Base URL", exact: true }).fill(HALF_TYPED);
  await leaveProviderDetail(page);
  await expectProvidersListAlone(page);
  noQuestions();
});
