import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test, expect } from "../support/fixtures";
import { openFileExplorer, openFileFromExplorer } from "../support/helpers/file-explorer";
import { largeMarkdownFixture } from "../fixtures/large-markdown";

test("reads and refreshes a large Markdown preview", async ({ page, withWorkspace }, info) => {
  test.setTimeout(120_000);
  const source = largeMarkdownFixture();
  const workspace = await withWorkspace({ prefix: "markdown-preview-perf-" });
  const file = path.join(workspace.repoPath, "long-document.md");
  await writeFile(file, source);
  await workspace.navigateTo();
  await page.addStyleTag({ content: '[data-testid="sidebar-usage"] { visibility: hidden; }' });
  await openFileExplorer(page);
  const started = await page.evaluate(() => performance.now());
  await openFileFromExplorer(page, "long-document.md");
  const pane = page.getByTestId("workspace-file-pane").filter({ visible: true });
  await expect(pane.getByRole("heading", { name: "Section 0", exact: true })).toBeVisible();
  await expect(pane.getByText("Loading file...", { exact: true })).toHaveCount(0);
  const ready = await page.evaluate(() => performance.now());
  const initial = await pane.evaluate((element) => ({
    elements: element.querySelectorAll("*").length,
    chunks: element.querySelectorAll('[data-testid="markdown-preview-chunk"]').length,
    headings: element.querySelectorAll("h1").length,
  }));
  await pane.screenshot({ path: info.outputPath("first-screen.png") });
  console.log("MARKDOWN_PREVIEW_VIEWPORT", JSON.stringify(await pane.boundingBox()));
  // Resolve the scroll host from the reading frame on both revisions.
  const scroll = async (fraction: number) =>
    pane.evaluate((element, value) => {
      let node = element.querySelector('[data-testid="markdown-preview-frame"]')?.parentElement;
      while (node && !/(auto|scroll)/.test(getComputedStyle(node).overflowY))
        node = node.parentElement;
      if (!node) throw new Error("Markdown scroll host is missing");
      node.scrollTop = value * (node.scrollHeight - node.clientHeight);
    }, fraction);
  await scroll(0.5);
  await expect(pane.getByRole("heading", { name: "Section 0", exact: true })).not.toBeInViewport();
  await page.evaluate(async () => {
    for (let frame = 0; frame < 2; frame++)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
  const anchor = await pane.evaluate((element) => {
    let host = element.querySelector('[data-testid="markdown-preview-frame"]')?.parentElement;
    while (host && !/(auto|scroll)/.test(getComputedStyle(host).overflowY))
      host = host.parentElement;
    if (!host) throw new Error("Markdown scroll host is missing");
    const viewport = host.getBoundingClientRect();
    const heading = [...element.querySelectorAll("h1")].find((node) => {
      const rect = node.getBoundingClientRect();
      return rect.top >= viewport.top && rect.bottom < viewport.bottom;
    });
    if (!heading) throw new Error("No visible middle heading");
    return { text: heading.textContent!, y: heading.getBoundingClientRect().y };
  });
  const updated = source + "\n# Appended section\n\nFresh content.\n";
  const updateStarted = performance.now();
  await writeFile(file, updated);
  await expect(
    pane.getByLabel(`${updated.split("\n").length} lines`, { exact: true }),
  ).toBeVisible();
  const appendMs = performance.now() - updateStarted;
  const heldHeading = pane.getByRole("heading", { name: anchor.text, exact: true });
  await expect(heldHeading).toBeInViewport();
  expect(Math.abs((await heldHeading.boundingBox())!.y - anchor.y)).toBeLessThan(2);
  await scroll(1);
  await expect(pane.getByRole("heading", { name: "Section 449", exact: true })).toBeVisible();
  await expect(pane.getByRole("heading", { name: "Appended section", exact: true })).toBeVisible();
  await pane.screenshot({ path: info.outputPath("last-screen.png") });
  const metrics = {
    bytes: Buffer.byteLength(source),
    lines: source.split("\n").length,
    readyMs: ready - started,
    initial,
    appendMs,
  };
  await info.attach("markdown-preview-metrics", {
    body: JSON.stringify(metrics, null, 2),
    contentType: "application/json",
  });
  console.log("MARKDOWN_PREVIEW_METRICS", JSON.stringify(metrics));
  // Regression: the original full-document renderer mounts every heading here.
  expect(initial.chunks).toBeGreaterThan(0);
  expect(initial.elements).toBeLessThan(1000);
  expect(initial.headings).toBeLessThan(50);
});

test("retains unchanged reading chunks after an earlier edit and viewport changes", async ({
  page,
  withWorkspace,
}) => {
  const workspace = await withWorkspace({ prefix: "markdown-preview-anchor-" });
  const file = path.join(workspace.repoPath, "reading.md");
  const source = largeMarkdownFixture();
  await writeFile(file, source);
  await workspace.navigateTo();
  await page.addStyleTag({ content: '[data-testid="sidebar-usage"] { visibility: hidden; }' });
  await openFileExplorer(page);
  await openFileFromExplorer(page, "reading.md");
  const pane = page.getByTestId("workspace-file-pane").filter({ visible: true });
  const scroll = pane.getByTestId("markdown-preview-scroll");
  await expect(scroll).toBeVisible();
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight / 2;
  });
  await page.evaluate(async () => {
    for (let frame = 0; frame < 2; frame++)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
  const anchor = await scroll.evaluate((element) => {
    const viewport = element.getBoundingClientRect();
    const heading = [...element.querySelectorAll("h1")].find((node) => {
      const rect = node.getBoundingClientRect();
      return rect.top >= viewport.top && rect.bottom < viewport.bottom;
    });
    if (!heading) throw new Error("No visible reading heading");
    return { text: heading.textContent!, y: heading.getBoundingClientRect().y };
  });
  const heading = pane.getByRole("heading", { name: anchor.text, exact: true });
  const original = await heading.elementHandle();
  const updated =
    "# New introduction\n\nA new paragraph.\n\n" + source.replace(/^---[\s\S]*?---\n\n/, "");
  await writeFile(file, updated);
  await expect(
    pane.getByLabel(`${updated.split("\n").length} lines`, { exact: true }),
  ).toBeVisible();
  await expect(heading).toBeInViewport();
  expect(await original!.evaluate((element) => element.isConnected)).toBe(true);
  expect(Math.abs((await heading.boundingBox())!.y - anchor.y)).toBeLessThan(2);
  await page
    .getByTestId("file-panel-bar")
    .getByRole("button", { name: "Source", exact: true })
    .click();
  await page
    .getByTestId("file-panel-bar")
    .getByRole("button", { name: "Preview", exact: true })
    .click();
  await expect(heading).toBeInViewport();
  await page.setViewportSize({ width: 1500, height: 900 });
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(pane.getByRole("heading", { name: "Section 449", exact: true })).toBeVisible();
  expect(await pane.getByTestId("markdown-preview-chunk").count()).toBeLessThan(15);
});
