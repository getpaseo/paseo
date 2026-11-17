import { expect, type Page } from "@playwright/test";
import type { MockAgentWorkspace } from "./mock-agent";

const DIAGRAM_NAME = "Diagram";

function renderedDiagram(page: Page) {
  const diagram = page.getByRole("img", { name: DIAGRAM_NAME }).last();
  const svg = diagram.locator("iframe").contentFrame().locator("#diagram svg");
  return { diagram, svg };
}

export async function requestDiagram(agent: MockAgentWorkspace): Promise<void> {
  await agent.client.sendAgentMessage(agent.agentId, "Render the requested Mermaid diagram.");
}

export async function expectDiagramWithLabels(
  page: Page,
  labels: readonly string[],
): Promise<void> {
  const { diagram, svg } = renderedDiagram(page);
  await expect(diagram).toBeVisible({ timeout: 30_000 });
  await expect(svg).toBeVisible({ timeout: 30_000 });
  for (const label of labels) {
    await expect(svg).toContainText(label);
  }
}

export async function expectDiagramRemainsRenderedWhileStreaming(
  page: Page,
  presentLabels: readonly string[],
  absentLabels: readonly string[] = [],
): Promise<void> {
  await expectDiagramWithLabels(page, presentLabels);
  const { svg } = renderedDiagram(page);
  for (const label of absentLabels) {
    await expect(svg.getByText(label, { exact: true })).toHaveCount(0);
  }
}

export async function waitForDiagramTurnToComplete(agent: MockAgentWorkspace): Promise<void> {
  await agent.client.waitForFinish(agent.agentId, 30_000);
}

export async function expectCompletedDiagram(page: Page, labels: readonly string[]): Promise<void> {
  await expectDiagramWithLabels(page, labels);
}

export async function reloadConversation(page: Page): Promise<void> {
  await page.reload({ waitUntil: "domcontentloaded" });
}

const FULLSCREEN_VIEWPORT = "mermaid-fullscreen-viewport";

function diagramSvg(page: Page, viewportTestId: string) {
  return page
    .getByTestId(`${viewportTestId}-canvas`)
    .last()
    .locator("iframe")
    .contentFrame()
    .locator("#diagram svg");
}

/**
 * The viewport toolbar only reveals itself on hover, so the diagram is hovered first. The
 * pointer is parked elsewhere beforehand so the hover transition fires even when a previous
 * step left the cursor inside the viewport.
 */
export async function openDiagramFullscreen(page: Page): Promise<void> {
  await page.mouse.move(0, 0);
  await page.getByTestId("mermaid-viewport-canvas").last().hover();
  await page.getByTestId("mermaid-fullscreen").last().click();
}

export async function closeDiagramFullscreen(page: Page): Promise<void> {
  await page.getByTestId(`${FULLSCREEN_VIEWPORT}-canvas`).hover();
  await page.getByTestId("mermaid-fullscreen-close").click();
}

export async function zoomAndPanFullscreenDiagram(
  page: Page,
  panRevealLabel = "N0",
): Promise<void> {
  const viewport = page.getByTestId(FULLSCREEN_VIEWPORT);
  const canvas = page.getByTestId(`${FULLSCREEN_VIEWPORT}-canvas`);
  const svg = diagramSvg(page, FULLSCREEN_VIEWPORT);
  const resetView = viewport.getByRole("button", { name: "Reset view", exact: true });
  const zoomIn = viewport.getByRole("button", { name: "Zoom in", exact: true });
  await canvas.hover();
  await expect(resetView).toBeDisabled();

  await page.mouse.wheel(0, -100);
  await expect(resetView).toBeEnabled();

  // Zoom until the top node leaves the viewport, then drag down to pan it back in.
  for (let step = 0; step < 3; step += 1) {
    await zoomIn.click();
  }
  const topLabel = svg.getByText(panRevealLabel, { exact: true });
  await expect(topLabel).not.toBeInViewport();

  await canvas.hover({ position: { x: 200, y: 120 } });
  await page.mouse.down();
  await page.mouse.move(200, 620, { steps: 10 });
  await page.mouse.up();
  await expect(topLabel).toBeInViewport();
  await expect(resetView).toBeEnabled();

  await resetView.click();
  await expect(resetView).toBeDisabled();
}

export async function closeDiagramFullscreenFromOutside(page: Page): Promise<void> {
  await page.getByTestId(`${FULLSCREEN_VIEWPORT}-canvas`).click({ position: { x: 8, y: 8 } });
}

export async function expectFullscreenDiagram(
  page: Page,
  labels: readonly string[],
): Promise<void> {
  const viewport = page.getByTestId(FULLSCREEN_VIEWPORT);
  await expect(viewport).toBeVisible({ timeout: 30_000 });
  const svg = diagramSvg(page, FULLSCREEN_VIEWPORT);
  await expect(svg).toBeVisible({ timeout: 30_000 });
  for (const label of labels) {
    await expect(svg).toContainText(label);
  }
}

export async function expectFullscreenDiagramClosed(page: Page): Promise<void> {
  await expect(page.getByTestId(FULLSCREEN_VIEWPORT)).toHaveCount(0);
}

/** Tall diagrams stay within the screen so their controls remain reachable. */
export async function expectInlineDiagramFitsViewport(page: Page): Promise<void> {
  const viewport = page.getByTestId("mermaid-viewport").last();
  await viewport.scrollIntoViewIfNeeded();
  await expect(viewport).toBeInViewport({ ratio: 1 });
  await viewport.hover();
  await expect(viewport.getByRole("button", { name: "Fullscreen", exact: true })).toBeInViewport();
}

/** Exercise pointer toggles and the controls encountered along that same journey. */
export async function toggleDiagramSourceAndVerifyControls(page: Page): Promise<void> {
  const viewport = page.getByTestId("mermaid-viewport").last();
  const iframe = await viewport.locator("iframe").elementHandle();
  for (let iteration = 0; iteration < 3; iteration++) {
    await viewport.hover();
    await page.getByRole("button", { name: "View source" }).last().click();
    const viewDiagram = page.getByRole("button", { name: "View diagram" }).last();
    await viewDiagram.click({ timeout: 10_000 });
    await expect(viewDiagram).toHaveCount(0);
    await expectFullscreenDiagramClosed(page);
    expect(
      await viewport.locator("iframe").evaluate((node, original) => node === original, iframe),
      "switching views preserves the rendered diagram",
    ).toBe(true);
  }
  await viewport.hover();
  await page.getByRole("button", { name: "View source" }).last().click();
  const hiddenFullscreen = viewport.getByRole("button", {
    name: "Fullscreen",
    includeHidden: true,
  });
  await hiddenFullscreen.focus();
  await expect(hiddenFullscreen).not.toBeFocused();
  await page.getByRole("button", { name: "View diagram" }).last().click();
  await viewport.hover();
  await expect(viewport.getByRole("button", { name: "Fullscreen", exact: true })).toBeInViewport();
  await viewport.getByRole("button", { name: "Zoom in" }).click();
  await expect(viewport.getByRole("button", { name: "Reset view" })).toBeEnabled();
  await viewport.getByRole("button", { name: "Reset view" }).click();
  await expect(viewport.getByRole("button", { name: "Reset view" })).toBeDisabled();
}

export async function diagramLabelLines(page: Page, label: string): Promise<number> {
  const { svg } = renderedDiagram(page);
  return svg.getByText(label, { exact: true }).evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size;
  });
}

async function clearClipboard(page: Page): Promise<void> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText(""));
}

async function readClipboard(page: Page): Promise<string> {
  return page.evaluate(() => navigator.clipboard.readText());
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

function boxesOverlap(a: Box, b: Box): boolean {
  const apartHorizontally = a.x + a.width <= b.x || b.x + b.width <= a.x;
  const apartVertically = a.y + a.height <= b.y || b.y + b.height <= a.y;
  return !apartHorizontally && !apartVertically;
}

/** The drawn diagram's toolbar copies its Mermaid source, the way a code block's Copy does. */
export async function expectToolbarCopiesDiagramSource(page: Page, source: string): Promise<void> {
  await clearClipboard(page);
  const viewport = page.getByTestId("mermaid-viewport").last();
  await page.mouse.move(0, 0);
  await viewport.hover();
  await viewport.getByRole("button", { name: "Copy code", exact: true }).click();
  await expect.poll(() => readClipboard(page)).toBe(source);
}

/**
 * In the source view, View diagram and the code block's own Copy sit side by side, so each takes
 * its own clicks: Copy copies the source and keeps the source view, View diagram goes back.
 */
export async function expectSourceViewCopiesDiagramSource(
  page: Page,
  source: string,
): Promise<void> {
  await clearClipboard(page);
  const viewport = page.getByTestId("mermaid-viewport").last();
  await page.mouse.move(0, 0);
  await viewport.hover();
  await viewport.getByRole("button", { name: "View source", exact: true }).click();
  const codeBlock = page.locator('[data-paseo-markdown-language="mermaid"]').last();
  await codeBlock.hover();
  const viewDiagram = page.getByRole("button", { name: "View diagram", exact: true }).last();
  const copy = codeBlock.getByRole("button", { name: "Copy code", exact: true });
  const viewDiagramBox = await viewDiagram.boundingBox();
  const copyBox = await copy.boundingBox();
  expect(viewDiagramBox, "View diagram has measurable layout").not.toBeNull();
  expect(copyBox, "Copy has measurable layout").not.toBeNull();
  expect(
    boxesOverlap(viewDiagramBox!, copyBox!),
    "View diagram and Copy do not cover each other",
  ).toBe(false);
  await copy.click();
  await expect.poll(() => readClipboard(page)).toBe(source);
  await expect(viewDiagram, "copying keeps the source view open").toBeVisible();
  await viewDiagram.click();
  await expect(viewDiagram).toHaveCount(0);
}
