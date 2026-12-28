import { expect, type ElementHandle, type Page } from "@playwright/test";

export interface PersistentShellNodes {
  expectUnchanged(page: Page): Promise<void>;
}

async function queryShellNodes(page: Page): Promise<{
  sidebarListScroll: ElementHandle<SVGElement | HTMLElement> | null;
  composer: ElementHandle<SVGElement | HTMLElement> | null;
}> {
  const sidebarListScroll = await page
    .getByTestId("sidebar-project-workspace-list-scroll")
    .first()
    .elementHandle();
  const composer = await page
    .getByTestId("message-input-root")
    .filter({ visible: true })
    .first()
    .elementHandle();
  return { sidebarListScroll, composer };
}

export async function capturePersistentShellNodes(page: Page): Promise<PersistentShellNodes> {
  const initial = await queryShellNodes(page);
  expect(initial.sidebarListScroll).not.toBeNull();
  expect(initial.composer).not.toBeNull();

  return {
    async expectUnchanged(currentPage: Page): Promise<void> {
      const current = await queryShellNodes(currentPage);
      expect(
        await initial.sidebarListScroll!.evaluate((a, b) => a === b, current.sidebarListScroll),
      ).toBe(true);
      expect(await initial.composer!.evaluate((a, b) => a === b, current.composer)).toBe(true);
    },
  };
}
