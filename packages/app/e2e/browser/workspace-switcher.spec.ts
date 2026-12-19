import { expect, type Page } from "@playwright/test";
import { test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { openCommandCenter } from "../support/helpers/command-center";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  expectSidebarWorkspaceSelected,
  switchWorkspaceViaSidebar,
} from "../support/helpers/workspace-ui";

async function holdSwitcherOpen(page: Page) {
  await page.keyboard.down("Alt");
  await page.keyboard.press("Backquote");
  const hud = page.getByTestId("workspace-switcher-hud");
  await expect(hud).toBeVisible();
  return hud;
}

async function readSwitcherRowIds(page: Page, serverId: string): Promise<string[]> {
  const rows = page.getByTestId("workspace-switcher-list").getByRole("menuitem");
  const prefix = `workspace-switcher-row-${serverId}:`;
  return rows.evaluateAll(
    (elements, rowPrefix) =>
      elements.map((element) =>
        (element.getAttribute("data-testid") ?? "").slice(rowPrefix.length),
      ),
    prefix,
  );
}

test("switches workspaces by visit MRU with fast tap-release, hold cycling, Esc cancel, digit jump, and Command Center", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const project = await seedWorkspace({
    repoPrefix: "workspace-switcher-",
    title: "Alpha",
  });
  const serverId = getServerId();

  try {
    const beta = await project.client.createWorkspace({
      source: { kind: "directory", path: project.repoPath },
      title: "Beta",
    });
    const gamma = await project.client.createWorkspace({
      source: { kind: "directory", path: project.repoPath },
      title: "Gamma",
    });
    const delta = await project.client.createWorkspace({
      source: { kind: "directory", path: project.repoPath },
      title: "Delta",
    });
    expect(beta.error).toBeNull();
    expect(gamma.error).toBeNull();
    expect(delta.error).toBeNull();

    const alphaId = project.workspaceId;
    const betaId = beta.workspace!.id;
    const gammaId = gamma.workspace!.id;
    const deltaId = delta.workspace!.id;

    await page.setViewportSize({ width: 1440, height: 960 });
    await gotoAppShell(page);

    // Establish explicit visit-order MRU: Delta -> Gamma -> Beta -> Alpha.
    for (const workspaceId of [alphaId, betaId, gammaId, deltaId]) {
      await switchWorkspaceViaSidebar({ page, serverId, workspaceId });
    }

    await test.step("quick tap-release ping-pongs between the two most recent workspaces", async () => {
      await page.keyboard.press("Alt+Backquote");
      await expect(page).toHaveURL(new RegExp(`/workspace/${gammaId}$`));
      await expectSidebarWorkspaceSelected({ page, serverId, workspaceId: gammaId });
      await expect(page.getByTestId("workspace-switcher-hud")).toHaveCount(0);

      await page.keyboard.press("Alt+Backquote");
      await expect(page).toHaveURL(new RegExp(`/workspace/${deltaId}$`));
      await expectSidebarWorkspaceSelected({ page, serverId, workspaceId: deltaId });
    });

    await test.step("holding the modifier opens the HUD, cycles without eager switching, and commits on release", async () => {
      const hud = await holdSwitcherOpen(page);
      try {
        // Web hold mode advertises the active web cycle key (`) and Release Alt.
        const footer = hud.getByTestId("workspace-switcher-footer");
        await expect(footer).toContainText("`");
        await expect(footer).toContainText("Release Alt");

        expect(await readSwitcherRowIds(page, serverId)).toEqual([
          deltaId,
          gammaId,
          betaId,
          alphaId,
        ]);
        await expect(hud).toHaveAttribute("tabindex", "-1");
        await expect(hud).toBeFocused();
        await expect(hud).toHaveCSS("outline-style", "none");
        const row0 = hud.getByTestId(`workspace-switcher-row-${serverId}:${deltaId}`);
        const gammaRow = hud.getByTestId(`workspace-switcher-row-${serverId}:${gammaId}`);
        const betaRow = hud.getByTestId(`workspace-switcher-row-${serverId}:${betaId}`);
        const alphaRow = hud.getByTestId(`workspace-switcher-row-${serverId}:${alphaId}`);
        await expect(row0).toHaveAttribute("tabindex", "-1");
        await expect(row0).toHaveCSS("outline-style", "none");
        await expect(gammaRow).toHaveAttribute("aria-selected", "true");
        await expect(hud).toHaveAttribute(
          "aria-activedescendant",
          (await gammaRow.getAttribute("id"))!,
        );

        await page.keyboard.press("Tab");
        await expect(betaRow).toHaveAttribute("aria-selected", "true");
        await expect(hud).toBeFocused();
        await expect(hud).toHaveAttribute(
          "aria-activedescendant",
          (await betaRow.getAttribute("id"))!,
        );
        await expect(row0).toHaveCSS("outline-style", "none");
        await expect(betaRow).toHaveCSS("outline-style", "none");
        // Must not switch intermediate workspaces while stepping.
        await expect(page).toHaveURL(new RegExp(`/workspace/${deltaId}$`));

        await page.keyboard.press("Tab");
        await expect(alphaRow).toHaveAttribute("aria-selected", "true");
        await expect(hud).toHaveAttribute(
          "aria-activedescendant",
          (await alphaRow.getAttribute("id"))!,
        );

        await page.keyboard.press("Shift+Tab");
        await expect(betaRow).toHaveAttribute("aria-selected", "true");
        await expect(hud).toHaveAttribute(
          "aria-activedescendant",
          (await betaRow.getAttribute("id"))!,
        );
      } finally {
        await page.keyboard.up("Alt");
      }

      await expect(hud).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/workspace/${betaId}$`));
      await expectSidebarWorkspaceSelected({ page, serverId, workspaceId: betaId });
    });

    await test.step("pressing Escape cancels without switching", async () => {
      const hud = await holdSwitcherOpen(page);
      try {
        await page.keyboard.press("Tab");
        await page.keyboard.press("Escape");
      } finally {
        await page.keyboard.up("Alt");
      }

      await expect(hud).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/workspace/${betaId}$`));
    });

    await test.step("pressing a 1-5 key jumps directly to that row", async () => {
      const hud = await holdSwitcherOpen(page);
      try {
        // Current MRU order: Beta, Delta, Gamma, Alpha -> key 4 jumps to Alpha.
        expect(await readSwitcherRowIds(page, serverId)).toEqual([
          betaId,
          deltaId,
          gammaId,
          alphaId,
        ]);
        await page.keyboard.press("Digit4");
      } finally {
        await page.keyboard.up("Alt");
      }

      await expect(hud).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/workspace/${alphaId}$`));
    });

    await test.step("Command Center opens the switcher in sticky mode", async () => {
      const panel = await openCommandCenter(page);
      await panel.getByTestId("command-center-input").fill("Switch recent workspace");
      await page.keyboard.press("Enter");

      const hud = page.getByTestId("workspace-switcher-hud");
      await expect(hud).toBeVisible();
      // Sticky mode stays open and commits on Enter (previous workspace is Beta).
      await page.keyboard.press("Enter");
      await expect(hud).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/workspace/${betaId}$`));
    });

    await test.step("skips navigation if a listed workspace is archived while the HUD is open", async () => {
      const panel = await openCommandCenter(page);
      await panel.getByTestId("command-center-input").fill("Switch recent workspace");
      await page.keyboard.press("Enter");

      const hud = page.getByTestId("workspace-switcher-hud");
      await expect(hud).toBeVisible();
      const archivedRow = hud.getByTestId(`workspace-switcher-row-${serverId}:${alphaId}`);
      await expect(archivedRow).toBeVisible();

      // Archive Alpha from another client while the frozen HUD stays open.
      const archived = await project.client.archiveWorkspace(alphaId);
      expect(archived.error).toBeNull();
      await expect(page.getByTestId(`sidebar-workspace-row-${serverId}:${alphaId}`)).toHaveCount(0);

      // Selecting the stale row closes the HUD cleanly without navigating away from Beta.
      await archivedRow.click();
      await expect(hud).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/workspace/${betaId}$`));
    });
  } finally {
    await project.cleanup();
  }
});
