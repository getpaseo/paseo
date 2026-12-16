import { expect, test } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import {
  closeCommandCenter,
  enterCommandCenterSublist,
  expectCommandCenterSublist,
  expectCommandCenterTab,
  expectCommandCenterTabs,
  openCommandCenter,
  selectCommandCenterTab,
} from "../support/helpers/command-center";
import {
  delayDirectorySuggestionResponses,
  holdDirectorySuggestionResponses,
  expectOneLineTruncatedFileResult,
  expectStableCommandCenterLayout,
  expectLayoutObservationToCatchPanelShift,
  failDirectorySuggestionRequests,
  startCommandCenterLayoutObservation,
  shiftOutsideCommandCenter,
} from "../support/helpers/command-center-file-search";
import {
  scrollCommandCenterAwayFromSelection,
  expectCommandCenterScrollToStayAt,
  expectKeyboardNavigationToResume,
} from "../support/helpers/command-center-scroll";
import { expectFileTabOpen } from "../support/helpers/file-explorer";
import { gotoWorkspace } from "../support/helpers/launcher";
import { getServerId } from "../support/helpers/server-id";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";

const FILE_PATH =
  "packages/app/src/command-center/features/workspace-file-search/layout-stability/needle-layout-stability-command-center.tsx";
const FILE_NAME = "needle-layout-stability-command-center.tsx";
const FILE_DIRECTORY =
  "packages/app/src/command-center/features/workspace-file-search/layout-stability";

function paseoSizedFiles(): Array<{ path: string; content: string }> {
  const files = Array.from({ length: 120 }, (_, index) => ({
    path: `packages/app/src/features/feature-${String(index).padStart(3, "0")}/index.ts`,
    content: `export const feature${index} = ${index};\n`,
  }));
  files.push({ path: FILE_PATH, content: "export const layoutNeedle = true;\n" });
  return files;
}

async function seedMatchingWorkspaces(count: number): Promise<SeededWorkspace[]> {
  return Promise.all(
    Array.from({ length: count }, (_, index) =>
      seedWorkspace({
        repoPrefix: `command-center-file-search-error-${String(index).padStart(2, "0")}-`,
        title: `Home failure ${String(index).padStart(2, "0")}`,
      }),
    ),
  );
}

test.use({
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/145.0 Safari/537.36",
});

test("workspace file search stays geometrically stable through delayed loading and results", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const seeded = await seedWorkspace({
    repoPrefix: "command-center-file-search-",
    title: "Paseo-shaped file search",
    repo: { files: paseoSizedFiles() },
  });

  try {
    await delayDirectorySuggestionResponses(page, 800);
    await gotoWorkspace(page, seeded.workspaceId);
    await page.keyboard.press("Meta+P");

    const panel = page.getByTestId("command-center-panel");
    await expect(panel).toBeVisible({ timeout: 30_000 });
    await expectCommandCenterSublist(panel, "Search files", "Search files...");
    await startCommandCenterLayoutObservation(page);

    await panel.getByTestId("command-center-input").fill(FILE_NAME);
    const row = panel.getByRole("button", {
      name: `${FILE_NAME} ${FILE_DIRECTORY}`,
    });
    await expect(row).toBeVisible({ timeout: 30_000 });
    await expectOneLineTruncatedFileResult(row, {
      filename: FILE_NAME,
      path: FILE_DIRECTORY,
    });

    await panel.getByTestId("command-center-input").fill("needle-layout");
    await page.waitForTimeout(150);
    expect(await row.isVisible()).toBe(true);
    await expect(panel.getByTestId("command-center-file-search-loading")).toBeVisible();
    await expect(panel.getByText("Searching files...", { exact: true })).toHaveCount(0);
    await expect(panel.getByTestId("command-center-file-search-loading")).toBeHidden();
    await shiftOutsideCommandCenter(page);
    await expectStableCommandCenterLayout(page);
    await expectLayoutObservationToCatchPanelShift(page);

    await row.click();
    await expectFileTabOpen(page, FILE_PATH);
  } finally {
    await seeded.cleanup();
  }
});

test("command center tabs rotate with Tab and never move the header", async ({ page }) => {
  const seeded = await seedWorkspace({
    repoPrefix: "command-center-tabs-",
    title: "Tab rotation",
  });

  try {
    await gotoWorkspace(page, seeded.workspaceId);
    const panel = page.getByTestId("command-center-panel");
    const header = panel.getByTestId("command-center-header");
    const input = panel.getByTestId("command-center-input");

    await test.step("⌘P opens on Search files sub-list and Backspace on an empty field returns to All", async () => {
      await page.keyboard.press("Meta+P");
      await expect(panel).toBeVisible({ timeout: 30_000 });
      await expectCommandCenterSublist(panel, "Search files", "Search files...");
      await page.keyboard.press("Backspace");
      await expectCommandCenterTab(panel, "All");
    });

    const results = panel.getByTestId("command-center-results");
    const headerOnAll = await header.boundingBox();
    const resultsTopOnAll = (await results.boundingBox())?.y;

    await test.step("Tab walks forward and wraps; Shift+Tab walks back", async () => {
      await page.keyboard.press("Tab");
      await expectCommandCenterTab(panel, "Workspaces");
      await page.keyboard.press("Tab");
      await expectCommandCenterTab(panel, "Projects");
      await page.keyboard.press("Tab");
      await expectCommandCenterTab(panel, "Archived");
      await page.keyboard.press("Tab");
      await expectCommandCenterTab(panel, "Actions");
      expect(await header.boundingBox()).toEqual(headerOnAll);
      expect((await results.boundingBox())?.y).toBe(resultsTopOnAll);
      await page.keyboard.press("Tab");
      await expectCommandCenterTab(panel, "All");
      await page.keyboard.press("Shift+Tab");
      await expectCommandCenterTab(panel, "Actions");
      await page.keyboard.press("Shift+Tab");
      await expectCommandCenterTab(panel, "Archived");
      await page.keyboard.press("Shift+Tab");
      await expectCommandCenterTab(panel, "Projects");
      await page.keyboard.press("Shift+Tab");
      await expectCommandCenterTab(panel, "Workspaces");
    });

    await test.step("rotating keeps the query", async () => {
      await input.fill("tab rot");
      await page.keyboard.press("Tab");
      await expectCommandCenterTab(panel, "Projects");
      await page.keyboard.press("Tab");
      await expectCommandCenterTab(panel, "Archived");
      await page.keyboard.press("Tab");
      await expectCommandCenterTab(panel, "Actions");
      await expect(input).toHaveValue("tab rot");
    });

    await test.step("clicking a tab keeps typing in the search field", async () => {
      await selectCommandCenterTab(panel, "Workspaces");
      await page.keyboard.press("Backspace");
      await expect(input).toHaveValue("tab ro");
      await expect(
        panel.getByTestId(`command-center-workspace-${getServerId()}:${seeded.workspaceId}`),
      ).toBeVisible();
    });

    await test.step("⌘K opens on All with All, Workspaces, Projects, Archived, Actions tabs", async () => {
      await page.keyboard.press("Escape");
      await expect(panel).not.toBeVisible();
      await page.keyboard.press("Meta+K");
      await expectCommandCenterTab(panel, "All");
      await expectCommandCenterTabs(panel, [
        "All",
        "Workspaces",
        "Projects",
        "Archived",
        "Actions",
      ]);
    });

    await test.step("overflowing filter tabs scroll into view on narrow viewports", async () => {
      const originalViewport = page.viewportSize() ?? { width: 1280, height: 720 };
      await page.setViewportSize({ width: 220, height: 640 });
      try {
        const tabsBar = panel.getByTestId("command-center-tabs");
        const metrics = await tabsBar.evaluate((el) => ({
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        }));
        expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);
        await page.keyboard.press("Shift+Tab");
        await expectCommandCenterTab(panel, "Actions");
        const actionsTab = panel.getByTestId("command-center-tab-actions");
        await expect(actionsTab).toBeInViewport({ ratio: 1 });
        await page.keyboard.press("Tab");
        await expectCommandCenterTab(panel, "All");
        const scrollLeft = await tabsBar.evaluate((el) => el.scrollLeft);
        expect(scrollLeft).toBe(0);
      } finally {
        await page.setViewportSize(originalViewport);
      }
    });

    await test.step("outside a workspace the same root tabs stay available without Search files", async () => {
      await closeCommandCenter(page);
      await openSettings(page);
      await page.keyboard.press("Meta+K");
      await expectCommandCenterTab(panel, "All");
      await expectCommandCenterTabs(panel, ["All", "Workspaces", "Archived", "Actions"]);
      await expect(panel.getByTestId("command-center-search-files")).toHaveCount(0);
      await page.keyboard.press("Tab");
      await expectCommandCenterTab(panel, "Workspaces");
      await page.keyboard.press("Tab");
      await expectCommandCenterTab(panel, "Archived");
      await page.keyboard.press("Tab");
      await expectCommandCenterTab(panel, "Actions");
      await page.keyboard.press("Tab");
      await expectCommandCenterTab(panel, "All");
    });
  } finally {
    await seeded.cleanup();
  }
});

test("root All stays free of file-search failures while Search files reports them", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const seeded = await seedMatchingWorkspaces(9);

  try {
    await failDirectorySuggestionRequests(page);
    await gotoWorkspace(page, seeded[0].workspaceId);
    const panel = await openCommandCenter(page);
    await panel.getByTestId("command-center-input").fill("home");

    await expect(panel.getByRole("button", { name: "Home", exact: true })).toBeVisible();
    await expect(panel.getByRole("button", { name: /Home failure 08/ })).toBeVisible();
    await expect(panel.getByTestId("command-center-search-error")).toHaveCount(0);

    await enterCommandCenterSublist(panel, "Search files", "Search files...");
    await expect(panel.getByTestId("command-center-search-error")).toHaveText(
      "Error: Test file search transport failure.",
    );
    await expect(panel.getByTestId("command-center-search-error")).toBeInViewport({
      ratio: 1,
    });
    await expect(panel.getByText("No matches", { exact: true })).toHaveCount(0);
  } finally {
    await Promise.allSettled(seeded.map((workspace) => workspace.cleanup()));
  }
});

test("manual scrolling cancels a pending file-search reveal and query editing restores it", async ({
  page,
}) => {
  const seeded = await seedWorkspace({
    repoPrefix: "command-center-delayed-scroll-",
    title: "Delayed file search scroll",
    repo: { files: paseoSizedFiles() },
  });
  try {
    const responses = await holdDirectorySuggestionResponses(page);
    await gotoWorkspace(page, seeded.workspaceId);
    await page.keyboard.press("Meta+P");
    const panel = page.getByTestId("command-center-panel");
    await expect(panel).toBeVisible();
    await panel.getByTestId("command-center-input").fill("index");
    await expect(panel.getByTestId("command-center-file-search-loading")).toBeHidden();
    await expect(
      panel.getByRole("button", {
        name: "index.ts packages/app/src/features/feature-000",
        exact: true,
      }),
    ).toBeVisible();

    responses.hold();
    await panel.getByTestId("command-center-input").fill("index.");
    await expect(panel.getByTestId("command-center-file-search-loading")).toBeVisible();
    const offset = await scrollCommandCenterAwayFromSelection(page, panel);
    await responses.release();
    await expect(panel.getByTestId("command-center-file-search-loading")).toBeHidden();
    await expectCommandCenterScrollToStayAt(panel, offset);
    await expectKeyboardNavigationToResume(page, panel, offset);

    const nextOffset = await scrollCommandCenterAwayFromSelection(page, panel);
    await panel.getByTestId("command-center-input").fill("index.ts");
    await expect(panel.getByTestId("command-center-file-search-loading")).toBeHidden();
    await expect
      .poll(() => panel.getByTestId("command-center-results").evaluate((el) => el.scrollTop))
      .toBeLessThan(nextOffset);
    await expect(
      panel.getByRole("button", {
        name: "index.ts packages/app/src/features/feature-000",
        exact: true,
      }),
    ).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+P");
    await expect(panel.getByTestId("command-center-input")).toHaveValue("");
    await panel.getByTestId("command-center-input").fill("index");
    await expect(
      panel.getByRole("button", {
        name: "index.ts packages/app/src/features/feature-000",
        exact: true,
      }),
    ).toBeInViewport({ ratio: 1 });
  } finally {
    await seeded.cleanup();
  }
});

test.describe("Compact file search context", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("a file result opens a sheet above the left sidebar", async ({ page }) => {
    const seeded = await seedWorkspace({
      repoPrefix: "compact-search-file-",
      title: "Compact file lookup",
      repo: { files: [{ path: "lookup.ts", content: "export const lookup = true;\n" }] },
    });
    try {
      await page.goto(`/h/${process.env.E2E_SERVER_ID}/workspace/${seeded.workspaceId}`);
      await page.getByRole("button", { name: "Open menu", exact: true }).click();
      const search = await openCommandCenter(page);
      await enterCommandCenterSublist(search, "Search files", "Search files...");
      await search.getByTestId("command-center-input").fill("lookup.ts");
      await search.getByRole("button", { name: "lookup.ts", exact: true }).click();
      await expect(page.getByTestId("sheet-tab-body")).toBeVisible();
      await expect(page.getByTestId("sheet-tab-header")).toContainText("lookup.ts");
      await page
        .getByTestId("sheet-tab-header")
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await expect(page.getByTestId("sheet-tab-body")).not.toBeVisible();
      await expect(page.getByRole("button", { name: "Close menu", exact: true })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      await expect(page.getByTestId("sidebar-search")).toBeVisible();
    } finally {
      await seeded.cleanup();
    }
  });
});
