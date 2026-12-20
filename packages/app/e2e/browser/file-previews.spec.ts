import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  expandFolder,
  expectFileTabOpen,
  openFileExplorer,
  openFileFromExplorer,
  openWorkspaceFile,
  replaceFileEditorText,
  selectFileView,
  visibleFileEditor,
  visibleFilePane,
} from "../support/helpers/file-explorer";
import { dragChipTo } from "../support/helpers/workspace-tabs";
import type { WithWorkspace } from "../support/helpers/with-workspace";

const RED_PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=",
  "base64",
);
const BLUE_PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const BLOCKED_PREVIEW_URL = "https://html-preview.invalid/leak";

const SCROLL_SECTIONS = Array.from({ length: 200 }, (_, index) => index);
const LONG_MARKDOWN = SCROLL_SECTIONS.map((i) => `## Section ${i}\n\nParagraph ${i}.\n`).join("\n");
const LONG_HTML = `<!doctype html><html><body>${SCROLL_SECTIONS.map((i) => `<h2>Section ${i}</h2><p>Paragraph ${i}</p>`).join("")}</body></html>`;

type FileView = "markdown preview" | "html preview" | "source";

function htmlPreview(page: Page) {
  return {
    host: page.getByTestId("file-html-preview"),
    document: page.frameLocator('[data-testid="file-html-preview"]'),
  };
}

function htmlPreviewFrame(page: Page) {
  const frame = page.frames().find((candidate) => candidate.url().startsWith("data:text/html"));
  if (!frame) throw new Error("The HTML preview frame is not loaded.");
  return frame;
}

async function followHtmlPreviewLink(page: Page, name: string): Promise<void> {
  await htmlPreview(page).document.getByRole("link", { name, exact: true }).click();
}

async function expectPageHandlesFragment(
  page: Page,
  handler: "Document" | "Window",
): Promise<void> {
  const preview = htmlPreview(page);
  await followHtmlPreviewLink(page, `${handler} handled jump`);
  await expect(preview.document.getByRole("status")).toHaveText(`${handler} handled click`);
  await expect(
    preview.document.getByRole("heading", { name: "Target section" }),
  ).not.toBeInViewport();
  expect(await preview.document.locator("body").evaluate(() => location.hash)).toBe("");
  expect(await preview.document.locator("body").evaluate(() => window.scrollY)).toBe(0);
}

/** How many times the app has read the file's contents from the daemon. */
function fileReadCount(
  gate: Awaited<ReturnType<typeof installDaemonWebSocketGate>>,
  fileName: string,
): number {
  return gate
    .getClientRequests("file_explorer_request")
    .filter((request) => request.mode === "file" && String(request.path).endsWith(fileName)).length;
}

async function expectMarkdownImageLoaded(page: Page, name: string): Promise<void> {
  const image = page.getByRole("button", { name, exact: true });
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBeGreaterThan(0);
}

function watchRequestsTo(page: Page, origin: string): string[] {
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().startsWith(origin)) requests.push(request.url());
  });
  return requests;
}

async function panZoomedImage(page: Page, viewportTestId: string): Promise<void> {
  const canvas = page.getByTestId(`${viewportTestId}-canvas`);
  const transformedContent = canvas.locator(":scope > div").first();
  const canvasBox = await canvas.boundingBox();
  expect(canvasBox, "the zoomable canvas should have measurable layout").not.toBeNull();
  const before = await transformedContent.boundingBox();
  expect(before, "the zoomed image should have measurable layout before dragging").not.toBeNull();
  expect(
    before!.width,
    "the zoomed image should overflow the viewport before panning",
  ).toBeGreaterThan(canvasBox!.width + 200);

  const startX = canvasBox!.x + canvasBox!.width / 2;
  const startY = canvasBox!.y + canvasBox!.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 120, startY - 40, { steps: 10 });
  await page.mouse.up();

  await expect
    .poll(async () => {
      const after = await transformedContent.boundingBox();
      return after ? Math.abs(after.x - before!.x) : 0;
    })
    .toBeGreaterThan(80);
}

/**
 * Moves the view's visible scroller to `offset` when given, and returns its offset. The
 * scroller is Markdown's scroll view, CodeMirror's scroller, or the HTML page itself.
 */
async function viewScroll(page: Page, view: FileView, offset?: number): Promise<number> {
  if (view === "html preview") {
    return htmlPreviewFrame(page).evaluate((target) => {
      if (target !== undefined) window.scrollTo(0, target);
      return window.scrollY;
    }, offset);
  }
  return page.evaluate(
    (input) => {
      const visible = (element: HTMLElement) => element.offsetParent !== null;
      let scroller: HTMLElement | null;
      if (input.view === "source") {
        scroller =
          [...document.querySelectorAll<HTMLElement>(".cm-scroller")].find(visible) ?? null;
      } else {
        scroller =
          [
            ...document.querySelectorAll<HTMLElement>('[data-testid="markdown-preview-frame"]'),
          ].find(visible) ?? null;
        while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 10)) {
          scroller = scroller.parentElement;
        }
      }
      if (!scroller) throw new Error(`No visible scroller for the ${input.view}.`);
      if (input.offset !== undefined) scroller.scrollTop = input.offset;
      return scroller.scrollTop;
    },
    { view, offset },
  );
}

/** Scrolls the view past the first screen and waits until two spaced reads agree. */
async function scrollDown(page: Page, view: FileView): Promise<number> {
  await expect(async () => {
    expect(await viewScroll(page, view, 1200)).toBeGreaterThan(1000);
  }).toPass({ timeout: 15_000 });
  // CodeMirror can adjust the offset once after a scroll; confirm it stays stable.
  let previous = -1;
  await expect
    .poll(
      async () => {
        const current = await viewScroll(page, view);
        const settled = previous >= 0 && current === previous;
        previous = current;
        return settled;
      },
      { intervals: [200, 200, 200], timeout: 5_000 },
    )
    .toBe(true);
  return previous;
}

async function expectOffsetKept(page: Page, view: FileView, offset: number): Promise<void> {
  await expect.poll(() => viewScroll(page, view), { timeout: 5_000 }).toBe(offset);
}

async function expectFileText(filePath: string, expected: string): Promise<void> {
  await expect.poll(() => readFile(filePath, "utf8")).toBe(expected);
}

async function expectWidthGreaterThan(
  locator: ReturnType<Page["locator"]>,
  minWidth: number,
): Promise<void> {
  await expect
    .poll(async () => (await locator.boundingBox())?.width ?? 0)
    .toBeGreaterThan(minWidth);
}

async function expectAttributeChanged(
  locator: ReturnType<Page["locator"]>,
  attribute: string,
  previousValue: string | null,
): Promise<void> {
  await expect.poll(() => locator.getAttribute(attribute)).not.toBe(previousValue);
}

async function openLongFile(
  page: Page,
  withWorkspace: WithWorkspace,
  name: string,
  content: string,
): Promise<void> {
  const workspace = await withWorkspace({ prefix: "file-view-scroll-" });
  await writeFile(path.join(workspace.repoPath, name), content);
  await workspace.navigateTo();
  await openWorkspaceFile(page, name);
  await expect(page.getByTestId("file-mode-preview")).toBeVisible({ timeout: 30_000 });
}

test.describe("Markdown and image previews", () => {
  test("refreshes Markdown and preserves edits across Preview and Source without re-reading", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(90_000);
    const gate = await installDaemonWebSocketGate(page);
    const workspace = await withWorkspace({ prefix: "file-editing-preview-" });
    const markdownPath = path.join(workspace.repoPath, "notes.md");
    await writeFile(markdownPath, "# First heading\n", "utf8");
    await workspace.navigateTo();
    await openWorkspaceFile(page, "notes.md");

    const filePane = visibleFilePane(page);
    const toolbar = page.getByTestId("file-panel-bar").filter({ visible: true });

    await test.step("shows Markdown preview metadata and refreshes on disk change", async () => {
      await expect(filePane.getByText("First heading", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Preview", exact: true })).toBeVisible();
      await expect(toolbar.getByLabel(/^File size/)).toBeVisible();
      await expect(toolbar.getByLabel("2 lines")).toBeVisible();
      await writeFile(markdownPath, "# Updated heading\n", "utf8");
      await expect(filePane.getByText("Updated heading", { exact: true })).toBeVisible();
    });

    await test.step("switches to Source without reading the file again", async () => {
      const reads = fileReadCount(gate, "notes.md");
      await selectFileView(page, "Source");
      await expect(page.getByTestId("file-source-editor")).toBeVisible();
      await expect(visibleFileEditor(page)).toContainText("# Updated heading");
      await expect(toolbar.getByLabel("Line 1, column 1")).toBeVisible();
      expect(fileReadCount(gate, "notes.md")).toBe(reads);
    });

    await test.step("shows Source edits in Preview and saves them to disk", async () => {
      await replaceFileEditorText(page, "# Saved from source\n");
      await expect(page.getByTestId("workspace-tab-modified-file_notes.md")).toBeVisible();
      await selectFileView(page, "Preview");
      await expect(
        filePane.getByRole("heading", { name: "Saved from source", exact: true }),
      ).toBeVisible();
      await expect(toolbar.getByLabel("Line 1, column 1")).toHaveCount(0);
      await expectFileText(markdownPath, "# Saved from source\n");
      await expect(page.getByTestId("workspace-tab-modified-file_notes.md")).not.toBeVisible();
    });
  });

  test("zooms, pans, and refreshes raster images and previews SVG", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(90_000);
    const workspace = await withWorkspace({ prefix: "file-image-preview-" });
    const imagePath = path.join(workspace.repoPath, "pixel.png");
    await writeFile(imagePath, RED_PIXEL);
    await writeFile(
      path.join(workspace.repoPath, "shape.svg"),
      await readFile(path.resolve(__dirname, "../mobile/fixtures/native-preview.svg")),
    );
    await workspace.navigateTo();
    await openWorkspaceFile(page, "pixel.png");

    const filePane = visibleFilePane(page);
    const image = filePane.locator("img");
    const imageCanvas = page.getByTestId("image-file-preview-canvas");

    await test.step("zooms, pans, and refreshes the raster image on disk change", async () => {
      await expect(image).toBeVisible();
      await expect(imageCanvas).toBeVisible();
      await imageCanvas.hover();
      const transformedContent = imageCanvas.locator(":scope > div").first();
      const fittedImageBox = await transformedContent.boundingBox();
      expect(fittedImageBox).not.toBeNull();
      const imageCanvasBox = await imageCanvas.boundingBox();
      expect(imageCanvasBox).not.toBeNull();
      await page.getByTestId("zoomable-viewport-toolbar").hover();
      const zoomIn = page.getByRole("button", { name: "Zoom in", exact: true });
      await zoomIn.click();
      await expectWidthGreaterThan(transformedContent, fittedImageBox!.width * 1.2);
      await zoomIn.click();
      await zoomIn.click();
      await zoomIn.click();
      await zoomIn.click();
      await expectWidthGreaterThan(transformedContent, imageCanvasBox!.width + 200);
      await panZoomedImage(page, "image-file-preview");
      const initialSource = await image.getAttribute("src");
      await writeFile(imagePath, BLUE_PIXEL);
      await expectAttributeChanged(image, "src", initialSource);
    });

    await test.step("renders the SVG preview at its intrinsic width", async () => {
      await openWorkspaceFile(page, "shape.svg");
      await expect(imageCanvas).toBeVisible();
      await expect(image).toBeVisible();
      await expect(image).toHaveJSProperty("naturalWidth", 240);
    });
  });

  test("renders local relative images inside Markdown preview", async ({ page, withWorkspace }) => {
    test.setTimeout(90_000);
    const workspace = await withWorkspace({ prefix: "file-md-relative-image-" });
    await mkdir(path.join(workspace.repoPath, "docs"), { recursive: true });
    await mkdir(path.join(workspace.repoPath, "data", "cache"), { recursive: true });
    await writeFile(path.join(workspace.repoPath, "docs", "sibling.png"), RED_PIXEL);
    await writeFile(path.join(workspace.repoPath, "data", "cache", "hero.png"), RED_PIXEL);
    await writeFile(
      path.join(workspace.repoPath, "docs", "guide.md"),
      [
        "# Guide",
        "",
        "![sibling](./sibling.png)",
        "",
        "![hero](../data/cache/hero.png?v=2#preview)",
        "",
      ].join("\n"),
      "utf8",
    );
    await workspace.navigateTo();
    await openFileExplorer(page);
    await expandFolder(page, "docs");
    await openFileFromExplorer(page, "guide.md");
    await expectFileTabOpen(page, "docs/guide.md");

    await expect(visibleFilePane(page).getByText("Guide", { exact: true })).toBeVisible();
    await expectMarkdownImageLoaded(page, "sibling");
    await expectMarkdownImageLoaded(page, "hero");
  });
});

test.describe("HTML previews", () => {
  test("splits a pane over an HTML preview and keeps the preview interactive", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "html-preview-split-" });
    await writeFile(
      path.join(workspace.repoPath, "plan.html"),
      '<button onclick="this.textContent=123">Run</button>',
    );
    await workspace.navigateTo();
    await openWorkspaceFile(page, "plan.html");

    const preview = htmlPreview(page);
    const button = preview.document.getByRole("button");
    await expect(button).toBeVisible();
    const tab = page.getByTestId("workspace-tab-file_plan.html");
    const target = await preview.host.boundingBox();
    if (!target) throw new Error("Missing HTML preview");
    await dragChipTo(page, tab, {
      x: target.x + target.width * 0.95,
      y: target.y + target.height / 2,
    });

    await expect(
      page.locator('[data-testid^="workspace-pane-"]').filter({ visible: true }),
    ).toHaveCount(2);
    await button.click();
    await expect(button).toHaveText("123");
  });

  test("previews and refreshes an HTML plan while preserving source access", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(90_000);
    const workspace = await withWorkspace({ prefix: "file-editing-html-preview-" });
    const htmlPath = path.join(workspace.repoPath, "plan.html");
    await writeFile(
      htmlPath,
      "<!doctype html><html><body><h1>Visual plan</h1></body></html>",
      "utf8",
    );
    await workspace.navigateTo();
    await openWorkspaceFile(page, "plan.html");

    const preview = htmlPreview(page);
    await expect(preview.host).toBeVisible();
    await expect(preview.host).toHaveAttribute("sandbox", /allow-scripts/);
    await expect(preview.host).not.toHaveAttribute("sandbox", /allow-same-origin/);
    await expect(preview.document.getByRole("heading", { name: "Visual plan" })).toBeVisible();

    await writeFile(
      htmlPath,
      "<!doctype html><html><body><h1>Updated plan</h1></body></html>",
      "utf8",
    );
    await expect(preview.document.getByRole("heading", { name: "Updated plan" })).toBeVisible();

    await selectFileView(page, "Source");
    await expect(page.getByTestId("file-source-editor")).toBeVisible();
    await expect(preview.host).toBeHidden();
    await selectFileView(page, "Preview");
    await expect(preview.host).toBeVisible();
  });

  test("shows the changed HTML page after the file changes on disk while Source shows", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "file-editing-html-hidden-change-" });
    const htmlPath = path.join(workspace.repoPath, "plan.html");
    await writeFile(htmlPath, "<!doctype html><html><body><h1>First plan</h1></body></html>");
    await workspace.navigateTo();
    await openWorkspaceFile(page, "plan.html");
    const preview = htmlPreview(page);
    await expect(preview.document.getByRole("heading", { name: "First plan" })).toBeVisible();

    await selectFileView(page, "Source");
    await writeFile(htmlPath, "<!doctype html><html><body><h1>Changed on disk</h1></body></html>");
    await expect(visibleFileEditor(page)).toContainText("Changed on disk");
    await selectFileView(page, "Preview");

    await expect(preview.document.getByRole("heading", { name: "Changed on disk" })).toBeVisible();
  });

  test("shows the HTML page edited in Source when Preview shows again", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "file-editing-html-hidden-edit-" });
    await writeFile(
      path.join(workspace.repoPath, "plan.html"),
      "<!doctype html><html><body><h1>First plan</h1></body></html>",
    );
    await workspace.navigateTo();
    await openWorkspaceFile(page, "plan.html");
    const preview = htmlPreview(page);
    await expect(preview.document.getByRole("heading", { name: "First plan" })).toBeVisible();

    await selectFileView(page, "Source");
    await replaceFileEditorText(
      page,
      "<!doctype html><html><body><h1>Edited plan</h1></body></html>",
    );
    await selectFileView(page, "Preview");

    await expect(preview.document.getByRole("heading", { name: "Edited plan" })).toBeVisible();
  });

  test("keeps HTML fragment links in the preview and scrolls to the target", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "html-fragments-" });
    await writeFile(
      path.join(workspace.repoPath, "fragments.html"),
      `<!doctype html><html><body>
<a href="#section">Jump to section</a>
<div style="height: 1200px"></div>
<h2 id="section">Target section</h2>
</body></html>`,
      "utf8",
    );
    await workspace.navigateTo();
    await openWorkspaceFile(page, "fragments.html");

    const preview = htmlPreview(page);
    await expect(preview.document.getByRole("link", { name: "Jump to section" })).toBeVisible();
    await preview.document.getByRole("link", { name: "Jump to section" }).click();

    await expect(
      preview.document.getByRole("heading", { name: "Target section" }),
    ).toBeInViewport();
    expect(await preview.document.locator("body").evaluate(() => location.hash)).toBe("#section");
    expect(await preview.document.locator("body").evaluate(() => window.scrollY)).toBeGreaterThan(
      0,
    );
  });

  test("lets an HTML page prevent fragment navigation", async ({ page, withWorkspace }) => {
    const workspace = await withWorkspace({ prefix: "html-fragment-handler-" });
    await writeFile(
      path.join(workspace.repoPath, "handled.html"),
      `<!doctype html><html><body>
<a href="#section" onclick="event.preventDefault(); document.querySelector('output').textContent = 'Page handled click'">Handled jump</a>
<output>Waiting for click</output>
<div style="height: 1200px"></div><h2 id="section">Target section</h2>
</body></html>`,
      "utf8",
    );
    await workspace.navigateTo();
    await openWorkspaceFile(page, "handled.html");

    const preview = htmlPreview(page);
    await preview.document.getByRole("link", { name: "Handled jump" }).click();
    await expect(preview.document.locator("output")).toHaveText("Page handled click");
    await expect(
      preview.document.getByRole("heading", { name: "Target section" }),
    ).not.toBeInViewport();
    expect(await preview.document.locator("body").evaluate(() => location.hash)).toBe("");
    expect(await preview.document.locator("body").evaluate(() => window.scrollY)).toBe(0);
  });

  test("respects delegated HTML fragment handlers and normal URL parsing", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "html-fragment-defaults-" });
    await writeFile(
      path.join(workspace.repoPath, "defaults.html"),
      `<!doctype html><html><body>
<nav style="position: fixed; top: 0; background: white">
<a href="#section" id="document-handler">Document handled jump</a>
<a href="#section" id="window-handler">Window handled jump</a>
<a href=" \t#section\n">Whitespace jump</a>
<a href="#100%">Percent jump</a>
<output>Waiting for click</output>
</nav>
<div style="height: 1200px"></div><h2 id="section">Target section</h2>
<div style="height: 1200px"></div><h2 id="100%">Percent target</h2>
<div style="height: 1200px"></div>
<script>
document.addEventListener('click', function(event) {
  if (event.target.id === 'document-handler') {
    event.preventDefault(); document.querySelector('output').textContent = 'Document handled click';
  }
});
window.addEventListener('click', function(event) {
  if (event.target.id === 'window-handler') {
    event.preventDefault(); document.querySelector('output').textContent = 'Window handled click';
  }
});
</script></body></html>`,
      "utf8",
    );
    await workspace.navigateTo();
    await openWorkspaceFile(page, "defaults.html");

    const preview = htmlPreview(page);
    await expectPageHandlesFragment(page, "Document");
    await expectPageHandlesFragment(page, "Window");

    await followHtmlPreviewLink(page, "Whitespace jump");
    await expect(
      preview.document.getByRole("heading", { name: "Target section" }),
    ).toBeInViewport();
    await followHtmlPreviewLink(page, "Percent jump");
    await expect(
      preview.document.getByRole("heading", { name: "Percent target" }),
    ).toBeInViewport();
  });

  test("handles HTML fragment targets, empty and missing fragments, and modified clicks", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "html-fragment-targets-" });
    await writeFile(
      path.join(workspace.repoPath, "targets.html"),
      `<!doctype html><html><head><style>:target { color: rgb(255, 0, 0); }</style></head><body>
<nav style="position: fixed; top: 0; background: white">
<a href="#section"><span>Nested jump</span></a>
<a href="#legacy">Named jump</a>
<a href="#encoded%20section">Encoded jump</a>
<a href="#missing">Missing jump</a>
<a href="#">Empty jump</a>
<output>Waiting for hashchange</output><output id="modified">Waiting for modified click</output>
</nav>
<div style="height: 1200px"></div><h2 id="section">Target section</h2>
<div style="height: 1200px"></div><a name="legacy">Named target</a>
<div style="height: 1200px"></div><h2 id="encoded section">Encoded target</h2>
<div style="height: 1200px"></div>
<script>
window.addEventListener('hashchange', function () { document.querySelector('output').textContent = location.hash || '(empty)'; });
function modifiedClick(event) {
  if (event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
    document.getElementById('modified').textContent = String(event.defaultPrevented);
    event.preventDefault();
  }
}
window.addEventListener('click', modifiedClick);
window.addEventListener('auxclick', modifiedClick);
window.addEventListener('contextmenu', modifiedClick);
</script></body></html>`,
      "utf8",
    );
    await workspace.navigateTo();
    await openWorkspaceFile(page, "targets.html");

    const preview = htmlPreview(page);
    const body = preview.document.locator("body");
    const nested = preview.document.getByText("Nested jump", { exact: true });
    await nested.click();
    await expect(preview.document.locator("output").first()).toHaveText("#section");
    await expect(
      preview.document.getByRole("heading", { name: "Target section" }),
    ).toBeInViewport();
    await expect(preview.document.locator("#section")).toHaveCSS("color", "rgb(255, 0, 0)");

    await body.evaluate(() => window.scrollTo(0, 0));
    await nested.click();
    await expect(
      preview.document.getByRole("heading", { name: "Target section" }),
    ).toBeInViewport();

    await preview.document.getByRole("link", { name: "Named jump" }).click();
    await expect(preview.document.getByText("Named target", { exact: true })).toBeInViewport();
    await expect(preview.document.locator("output").first()).toHaveText("#legacy");

    await preview.document.getByRole("link", { name: "Encoded jump" }).click();
    await expect(
      preview.document.getByRole("heading", { name: "Encoded target" }),
    ).toBeInViewport();
    await expect(preview.document.locator("output").first()).toHaveText("#encoded%20section");
    const scrollY = await body.evaluate(() => window.scrollY);
    await preview.document.getByRole("link", { name: "Missing jump" }).click();
    expect(await body.evaluate(() => location.hash)).toBe("#missing");
    expect(await body.evaluate(() => window.scrollY)).toBe(scrollY);

    await preview.document.getByRole("link", { name: "Empty jump" }).click();
    await expect(preview.document.locator("output").first()).toHaveText("(empty)");
    expect(await body.evaluate(() => window.scrollY)).toBe(0);

    for (const modifier of ["Control", "Meta", "Shift", "Alt"] as const) {
      await nested.click({ modifiers: [modifier] });
      await expect(preview.document.locator("#modified")).toHaveText("false");
    }
    await nested.click({ button: "middle" });
    await expect(preview.document.locator("#modified")).toHaveText("false");
    expect(await body.evaluate(() => location.hash)).toBe("");
    expect(await body.evaluate(() => window.scrollY)).toBe(0);
  });

  test("runs inline scripts without allowing fetch egress", async ({ page, withWorkspace }) => {
    test.setTimeout(90_000);
    const workspace = await withWorkspace({ prefix: "file-editing-html-csp-" });
    await writeFile(
      path.join(workspace.repoPath, "probe.html"),
      `<!doctype html><html><head><title>probe</title></head><body>
<h1 id="script-result">Inline script did not run</h1>
<p id="network-result">Network request not attempted</p>
<p id="document-mode">Standards mode not detected</p>
<script>
  document.getElementById("script-result").textContent = "Inline script ran";
  if (document.compatMode === "CSS1Compat") {
    document.getElementById("document-mode").textContent = "Standards mode enabled";
  }
  var networkResult = document.getElementById("network-result");
  fetch("${BLOCKED_PREVIEW_URL}", { method: "POST", body: "repo-content" })
    .then(function () { networkResult.textContent = "Network request allowed"; })
    .catch(function () { networkResult.textContent = "Network request blocked"; });
</script>
</body></html>`,
      "utf8",
    );
    await workspace.navigateTo();

    const blockedRequests = watchRequestsTo(page, BLOCKED_PREVIEW_URL);

    await openWorkspaceFile(page, "probe.html");

    const preview = htmlPreview(page);
    await expect(
      preview.document.getByRole("heading", { name: "Inline script ran" }),
    ).toBeVisible();
    await expect(
      preview.document.getByText("Standards mode enabled", { exact: true }),
    ).toBeVisible();
    await expect(
      preview.document.getByText("Network request blocked", { exact: true }),
    ).toBeVisible();
    expect(blockedRequests).toEqual([]);
  });

  test("isolates HTML plans from the app origin and storage", async ({ page, withWorkspace }) => {
    test.setTimeout(90_000);
    const workspace = await withWorkspace({ prefix: "file-editing-html-origin-" });
    await writeFile(
      path.join(workspace.repoPath, "origin.html"),
      `<!doctype html><html><body>
<p id="parent">?</p><p id="storage">?</p><p id="cookie">?</p>
<script>
  function report(id, label, probe) {
    try { probe(); document.getElementById(id).textContent = label + " reachable"; }
    catch (error) { document.getElementById(id).textContent = label + " blocked"; }
  }
  report("parent", "Parent DOM", function () { return parent.document.body; });
  report("cookie", "Cookies", function () { return document.cookie; });
  // The page gets an in-memory stand-in: it must not see the app's storage, and its writes must not reach it.
  var seen = localStorage.getItem("app-storage-probe");
  localStorage.setItem("preview-storage-probe", "written");
  document.getElementById("storage").textContent = seen === null ? "Storage isolated" : "Storage shared";
</script>
</body></html>`,
      "utf8",
    );
    await workspace.navigateTo();
    await page.evaluate(() => window.localStorage.setItem("app-storage-probe", "app"));
    await openWorkspaceFile(page, "origin.html");

    const preview = htmlPreview(page);
    await expect(preview.document.getByText("Parent DOM blocked", { exact: true })).toBeVisible();
    await expect(preview.document.getByText("Storage isolated", { exact: true })).toBeVisible();
    await expect(preview.document.getByText("Cookies blocked", { exact: true })).toBeVisible();
    expect(
      await page.evaluate(() => window.localStorage.getItem("preview-storage-probe")),
    ).toBeNull();
  });
});

test.describe("File view scroll restoration", () => {
  test("Markdown preview keeps its scroll offset after showing Source", async ({
    page,
    withWorkspace,
  }) => {
    await openLongFile(page, withWorkspace, "long.md", LONG_MARKDOWN);
    const offset = await scrollDown(page, "markdown preview");

    await selectFileView(page, "Source");
    await expect(page.getByTestId("file-source-editor")).toBeVisible();
    await selectFileView(page, "Preview");

    await expectOffsetKept(page, "markdown preview", offset);
  });

  test("HTML preview keeps its scroll offset after showing Source", async ({
    page,
    withWorkspace,
  }) => {
    await openLongFile(page, withWorkspace, "long.html", LONG_HTML);
    const offset = await scrollDown(page, "html preview");

    await selectFileView(page, "Source");
    await expect(page.getByTestId("file-source-editor")).toBeVisible();
    await selectFileView(page, "Preview");

    await expectOffsetKept(page, "html preview", offset);
  });

  test("Source keeps its scroll offset after showing Preview", async ({ page, withWorkspace }) => {
    await openLongFile(page, withWorkspace, "long.md", LONG_MARKDOWN);
    await selectFileView(page, "Source");
    const offset = await scrollDown(page, "source");

    await selectFileView(page, "Preview");
    await expect(page.getByTestId("markdown-preview-frame")).toBeVisible();
    await selectFileView(page, "Source");

    await expectOffsetKept(page, "source", offset);
  });
});
