import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { expect, type ElementHandle, type Page } from "@playwright/test";
import { getServerId } from "./server-id";

export interface ShellFrameSample {
  viewportWidth: number;
  leadingPosition: string | null;
  leadingWidth: number;
  mainWidth: number;
  explorerWidth: number;
  desktopTabRailVisible: boolean;
}

export interface ExpectedShellGeometry {
  leadingPosition: "relative" | "absolute";
  leadingWidth?: number;
  mainWidth: number;
  explorerWidth: number;
  desktopTabRailVisible?: boolean;
}

async function startFrameGeometryRecorder(page: Page): Promise<void> {
  await page.evaluate(() => {
    const samples: ShellFrameSample[] = [];
    let active = true;
    const isElementVisible = (element: HTMLElement | null): boolean => {
      if (!element) return false;
      const style = getComputedStyle(element);
      if (style.display === "none") return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const roundedWidth = (element: HTMLElement | null): number =>
      Math.round(element?.getBoundingClientRect().width ?? 0);
    const capture = () => {
      const leadingSlot = document.querySelector<HTMLElement>(
        '[data-testid="leading-region-slot"]',
      );
      const mainPane = document.querySelector<HTMLElement>('[data-testid="workspace-pane-main"]');
      const explorer = document.querySelector<HTMLElement>(
        '[data-testid="workspace-explorer-sidebar"]',
      );
      const tabRail =
        mainPane?.querySelector<HTMLElement>('[data-testid="workspace-tabs-row"]') ?? null;
      const leadingPosition = leadingSlot ? getComputedStyle(leadingSlot).position : null;

      samples.push({
        viewportWidth: window.innerWidth,
        leadingPosition,
        leadingWidth: leadingPosition === "relative" ? roundedWidth(leadingSlot) : 0,
        mainWidth: roundedWidth(mainPane),
        explorerWidth: Math.max(0, roundedWidth(explorer)),
        desktopTabRailVisible: isElementVisible(tabRail),
      });
      if (active) {
        requestAnimationFrame(capture);
      }
    };
    const host = window as unknown as {
      __paseoShellRecorder?: { stop: () => ShellFrameSample[] };
    };
    host.__paseoShellRecorder = {
      stop: () => {
        active = false;
        return samples;
      },
    };
    requestAnimationFrame(capture);
  });
}

async function stopFrameGeometryRecorder(page: Page): Promise<ShellFrameSample[]> {
  return page.evaluate(() => {
    const host = window as unknown as {
      __paseoShellRecorder?: { stop: () => ShellFrameSample[] };
    };
    return host.__paseoShellRecorder?.stop() ?? [];
  });
}

async function waitAnimationFrames(page: Page, count = 6): Promise<void> {
  await page.evaluate(
    (frames) =>
      new Promise<void>((resolve) => {
        let remaining = frames;
        const tick = () => {
          remaining -= 1;
          if (remaining <= 0) {
            resolve();
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    count,
  );
}

async function expectElementWidth(
  page: Page,
  testId: string,
  expectedWidth: number,
): Promise<void> {
  await expect
    .poll(async () => Math.round((await page.getByTestId(testId).boundingBox())?.width ?? 0))
    .toBe(expectedWidth);
}

export async function openPortraitWorkspace(page: Page, workspaceId: string): Promise<void> {
  await page.setViewportSize({ width: 800, height: 1280 });
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));
  await expect(page.getByTestId("wide-shell")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("workspace-pane-main")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("leading-region-slot")).toBeVisible();
  await expectElementWidth(page, "leading-region-slot", 320);
  await expectElementWidth(page, "workspace-pane-main", 480);
}

export async function openPortraitExplorerAndVerifySingleFrame(page: Page): Promise<void> {
  await startFrameGeometryRecorder(page);
  await page.getByRole("button", { name: "Open Explorer sidebar" }).click();
  await expect(
    page.getByTestId("workspace-explorer-sidebar").filter({ visible: true }),
  ).toBeVisible();
  await waitAnimationFrames(page, 10);
  const samples = await stopFrameGeometryRecorder(page);

  const openedSamples = samples.filter((sample) => sample.explorerWidth > 0);
  expect(openedSamples.length).toBeGreaterThan(0);

  for (const sample of samples) {
    expect(sample.leadingWidth > 0 && sample.explorerWidth > 0).toBe(false);
    expect(sample.mainWidth).toBe(480);
    expect(sample.desktopTabRailVisible).toBe(false);
  }
  for (const sample of openedSamples) {
    expect(sample.explorerWidth).toBe(320);
    expect(sample.leadingPosition).toBe("absolute");
  }
}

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

export async function resizeViewportAndExpectSingleFrameGeometry(
  page: Page,
  input: {
    viewport: { width: number; height: number };
    shellTestId?: "compact-shell" | "wide-shell";
    expected: ExpectedShellGeometry;
  },
): Promise<void> {
  await startFrameGeometryRecorder(page);
  await page.setViewportSize(input.viewport);
  if (input.shellTestId) {
    await expect(page.getByTestId(input.shellTestId)).toBeVisible();
  } else {
    await expectElementWidth(page, "workspace-pane-main", input.expected.mainWidth);
  }
  await waitAnimationFrames(page, 6);
  const samples = (await stopFrameGeometryRecorder(page)).filter(
    (sample) => sample.viewportWidth === input.viewport.width,
  );
  expect(samples.length).toBeGreaterThan(0);

  for (const sample of samples) {
    expect(sample.leadingPosition).toBe(input.expected.leadingPosition);
    if (input.expected.leadingWidth !== undefined) {
      expect(sample.leadingWidth).toBe(input.expected.leadingWidth);
    }
    expect(sample.mainWidth).toBe(input.expected.mainWidth);
    expect(sample.explorerWidth).toBe(input.expected.explorerWidth);
    if (input.expected.desktopTabRailVisible !== undefined) {
      expect(sample.desktopTabRailVisible).toBe(input.expected.desktopTabRailVisible);
    }
  }
}
