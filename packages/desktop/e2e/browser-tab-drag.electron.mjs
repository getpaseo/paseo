import fs from "node:fs";
import path from "node:path";
import { expect } from "@playwright/test";

const timeoutMs = 90_000;
// The target page paints solid red, so any other color at a point is app chrome drawn above it.
const PAGE_RED = [255, 0, 0];

async function readGuestJson(call, browserId, source) {
  const evaluated = await call("browser_evaluate", { browserId, function: source });
  return JSON.parse(evaluated.resultJson);
}

async function boundsOf(locator, label) {
  const bounds = await locator.boundingBox();
  expect(bounds, `${label} has no bounds`).toBeTruthy();
  return bounds;
}

function centerOf(bounds) {
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
}

// capturePage composites guest pixels exactly as the window shows them.
async function readWindowPixel({ page, evaluateMain, point, screenshotPath }) {
  const base64 = await evaluateMain(
    "return win.capturePage().then((image) => image.toPNG().toString('base64'));",
  );
  if (screenshotPath) fs.writeFileSync(screenshotPath, Buffer.from(base64, "base64"));
  return page.evaluate(
    async ({ data, x, y }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      const scale = image.width / innerWidth;
      return [
        ...context.getImageData(Math.floor(x * scale), Math.floor(y * scale), 1, 1).data,
      ].slice(0, 3);
    },
    { data: base64, ...point },
  );
}

async function expectPaintedAbovePage(input, label, colorWithoutIt) {
  await expect
    .poll(() => readWindowPixel(input), { message: `${label} is hidden behind the web page` })
    .not.toEqual(colorWithoutIt);
}

async function expectBrowserTakesPointer(page, browserId) {
  await expect
    .poll(
      () =>
        page.evaluate(
          (id) =>
            getComputedStyle(document.querySelector(`[data-paseo-browser-surface="${id}"]`))
              .pointerEvents,
          browserId,
        ),
      { message: "the browser page must take the pointer again after the drag" },
    )
    .toBe("auto");
}

async function startTabDrag(page, tab) {
  const start = centerOf(await boundsOf(tab, "dragged tab"));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 20, start.y, { steps: 4 });
  await expect(page.getByTestId("workspace-tab-drag-ghost")).toBeVisible();
}

async function dragPointerTo(page, point) {
  await page.mouse.move(point.x, point.y, { steps: 20 });
}

// The drop highlight is a placement component: it is only right relative to the pane it covers.
async function expectDropHighlightOnSide(page, side, surfaceBounds) {
  const middle = surfaceBounds.x + surfaceBounds.width / 2;
  await expect
    .poll(
      async () => {
        const highlight = await page.getByTestId("split-drop-preview").boundingBox();
        if (!highlight) return "none";
        return highlight.x + highlight.width / 2 < middle ? "left" : "right";
      },
      { message: `the drop highlight must follow the pointer to the ${side} edge` },
    )
    .toBe(side);
}

export async function runBrowserTabDragRegression({
  page,
  call,
  evaluateMain,
  resizeWindow,
  serverId,
  workspaceId,
  agentId,
  targetUrl,
  artifactDir,
}) {
  const workspaceKey = `${serverId}:${workspaceId}`;
  await page.getByTestId(`sidebar-workspace-row-${workspaceKey}`).click({ timeout: timeoutMs });
  const deck = page.getByTestId(`workspace-deck-entry-${workspaceKey}`);
  await deck.waitFor({ state: "visible" });

  // Both halves of the split must stay above the compact-header breakpoint.
  const previousSize = await resizeWindow({ width: 1920, height: 1080 });
  let browserId = null;
  try {
    await page.waitForFunction(() => innerWidth >= 1920, null, { timeout: timeoutMs });
    const agentTab = deck.getByTestId(`workspace-tab-agent_${agentId}`);
    await agentTab.click({ timeout: timeoutMs });

    ({ browserId } = await call("browser_new_tab", { url: targetUrl }));
    await call("browser_wait", { browserId, text: "Bridge target" });
    await deck.getByTestId(`workspace-tab-browser_${browserId}`).click();
    await expectBrowserTakesPointer(page, browserId);
    const surface = page.locator(`[data-paseo-browser-surface="${browserId}"]`);
    const surfaceBounds = await boundsOf(surface, "browser surface");
    const middleY = surfaceBounds.y + surfaceBounds.height / 2;
    const leftEdge = { x: surfaceBounds.x + surfaceBounds.width * 0.08, y: middleY };
    const rightEdge = { x: surfaceBounds.x + surfaceBounds.width * 0.92, y: middleY };

    // Escape cancels the drag and gives the page its pointer back.
    await startTabDrag(page, agentTab);
    await dragPointerTo(page, rightEdge);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(page.getByTestId("split-drop-preview")).toHaveCount(0);
    await expectBrowserTakesPointer(page, browserId);

    await readGuestJson(
      call,
      browserId,
      `() => {
        window.__dragPointerEvents = [];
        for (const type of ["pointermove", "pointerup"]) {
          addEventListener(type, () => window.__dragPointerEvents.push(type));
        }
        return true;
      }`,
    );
    await startTabDrag(page, agentTab);
    await dragPointerTo(page, leftEdge);
    await expectDropHighlightOnSide(page, "left", surfaceBounds);
    await dragPointerTo(page, rightEdge);
    await expectDropHighlightOnSide(page, "right", surfaceBounds);

    // Sample the highlight away from the ghost, which follows the pointer.
    const highlightPoint = {
      x: surfaceBounds.x + surfaceBounds.width * 0.75,
      y: surfaceBounds.y + surfaceBounds.height * 0.8,
    };
    await expectPaintedAbovePage(
      {
        page,
        evaluateMain,
        point: highlightPoint,
        screenshotPath: path.join(artifactDir, "tab-drag-over-browser.png"),
      },
      "the drop highlight",
      PAGE_RED,
    );
    const untouchedPoint = { x: surfaceBounds.x + surfaceBounds.width * 0.25, y: highlightPoint.y };
    await expect
      .poll(() => readWindowPixel({ page, evaluateMain, point: untouchedPoint }))
      .toEqual(PAGE_RED);
    const ghost = await boundsOf(page.getByTestId("workspace-tab-drag-ghost"), "drag ghost");
    // The ghost sits on the highlight, so compare with the highlight's color, not the page's.
    await expectPaintedAbovePage(
      { page, evaluateMain, point: { x: ghost.x + 4, y: ghost.y + ghost.height / 2 } },
      "the dragged tab",
      await readWindowPixel({ page, evaluateMain, point: highlightPoint }),
    );
    expect(
      await readGuestJson(call, browserId, "() => window.__dragPointerEvents"),
      "the web page received pointer events that belong to the tab drag",
    ).toEqual([]);

    await page.mouse.up();
    const rails = deck.getByTestId("workspace-tabs-row").filter({ visible: true });
    await expect(rails).toHaveCount(2);
    await expect(rails.last().getByTestId(`workspace-tab-agent_${agentId}`)).toBeVisible();
    await expectBrowserTakesPointer(page, browserId);
    expect(
      await readGuestJson(call, browserId, "() => window.__dragPointerEvents"),
      "the web page received the release that ended the tab drag",
    ).not.toContain("pointerup");

    // Dropping in the middle of the page moves the tab back and leaves one pane.
    await startTabDrag(page, agentTab);
    await dragPointerTo(page, centerOf(await boundsOf(surface, "browser surface")));
    await expect(page.getByTestId("split-drop-preview")).toBeVisible();
    await page.mouse.up();
    await expect(rails).toHaveCount(1);
    return { cancel: "passed", split: "passed", move: "passed", paintedAbovePage: "passed" };
  } finally {
    if (browserId) await call("browser_close_tab", { browserId });
    await resizeWindow(previousSize);
  }
}
