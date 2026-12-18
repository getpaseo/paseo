import { expect, type Locator, type Page, test, waitForHydration } from "./fixtures";

// The foliage and butterflies are decorative and hidden from assistive technology, so they are
// found by test id. Their whole job is placement relative to the page, so these tests compare
// where they are drawn with the headline and with the leaves they sit on.

const DESKTOP = { width: 1440, height: 900 };

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Point {
  x: number;
  y: number;
}

/** Records page errors and console errors, which include React hydration failures. */
function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(message.text());
    }
  });
  return errors;
}

async function openDesktopPage(page: Page, path = "/") {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize(DESKTOP);
  await page.goto(path);
  await waitForHydration(page);
}

function atmosphere(page: Page) {
  return page.getByTestId("hero-atmosphere");
}

function butterflies(page: Page) {
  return page.getByTestId("hero-butterfly");
}

/** The butterfly's drawing, which is centred on its body. */
function drawingOf(butterfly: Locator) {
  return butterfly.locator("svg");
}

async function boxOf(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return box as Box;
}

const centerOf = (box: Box): Point => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

async function bodyOf(butterfly: Locator): Promise<Point> {
  return centerOf(await boxOf(drawingOf(butterfly)));
}

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** The headline's text, which is narrower than its full-width block. */
async function headlineTextBox(page: Page): Promise<Box> {
  return page.getByRole("heading", { level: 1 }).evaluate((heading) => {
    const range = document.createRange();
    range.selectNodeContents(heading);
    const r = range.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  });
}

/** How far the butterfly's body is from the nearest leaf tip a butterfly may sit on. */
async function distanceToNearestLeaf(page: Page, butterfly: Locator): Promise<number> {
  const body = await bodyOf(butterfly);
  const leaves = await atmosphere(page)
    .locator("[data-understory-perch]")
    .evaluateAll((perches) =>
      perches.map((perch) => {
        const r = perch.getBoundingClientRect();
        return { x: r.left, y: r.top };
      }),
    );
  return Math.min(...leaves.map((leaf) => distance(body, leaf)));
}

/** Waits for the browser to paint this many frames. */
async function waitFrames(page: Page, frames: number) {
  await page.evaluate(async (count) => {
    for (let i = 0; i < count; i++) {
      await new Promise(requestAnimationFrame);
    }
  }, frames);
}

/** Every position, tilt and wing shape the scene draws, to tell whether anything moved. */
async function sceneDrawing(page: Page): Promise<string[]> {
  return atmosphere(page).evaluate((host) =>
    Array.from(host.querySelectorAll("[style], path"), (element) =>
      element instanceof SVGPathElement
        ? (element.getAttribute("d") ?? "")
        : (element.getAttribute("style") ?? ""),
    ),
  );
}

/** Follows the butterfly with the cursor for a while, and returns every box it was drawn in. */
async function chaseButterfly(page: Page, butterfly: Locator): Promise<Box[]> {
  const path: Box[] = [];
  for (let i = 0; i < 40; i++) {
    const box = await boxOf(drawingOf(butterfly));
    path.push(box);
    const { x, y } = centerOf(box);
    await page.mouse.move(x + Math.cos(i / 4) * 30, y + Math.sin(i / 4) * 30, { steps: 3 });
  }
  return path;
}

/** The cursor moves into the middle of the headline, which the butterflies ignore. */
async function moveCursorAway(page: Page) {
  const headline = centerOf(await headlineTextBox(page));
  await page.mouse.move(headline.x, headline.y, { steps: 5 });
}

async function hasPageOverflow(page: Page): Promise<boolean> {
  return page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
}

async function runningAnimations(page: Page): Promise<number> {
  return atmosphere(page).evaluate(
    (host) => host.getAnimations({ subtree: true }).filter((a) => a.playState === "running").length,
  );
}

test("the hero foliage frames the page, and only a chased butterfly moves", async ({ page }) => {
  const errors = collectErrors(page);
  await openDesktopPage(page);

  await test.step("draws two butterflies in the foliage without widening the page", async () => {
    await expect(atmosphere(page)).toBeAttached();
    await expect(butterflies(page)).toHaveCount(2);
    await expect(butterflies(page).first()).toBeVisible();
    expect(await hasPageOverflow(page)).toBe(false);
  });

  const left = butterflies(page).first();
  const perched = await bodyOf(left);

  await test.step("sweeping across the header, headline and mockup disturbs nothing", async () => {
    const headline = await headlineTextBox(page);
    await page.mouse.move(DESKTOP.width / 2, 30);
    await page.mouse.move(headline.x + 20, headline.y + headline.height / 2, { steps: 20 });
    await page.mouse.move(headline.x + headline.width - 20, headline.y + 40, { steps: 20 });
    await page.mouse.move(DESKTOP.width / 2, 760, { steps: 20 });
    expect(distance(await bodyOf(left), perched)).toBeLessThan(3);
  });

  await test.step("the page under the foliage still takes clicks", async () => {
    await page.getByRole("button", { name: "Switch to light theme" }).first().click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(butterflies(page).first()).toBeVisible();
  });

  await test.step("a chased butterfly dodges beside the headline, never across it", async () => {
    await page.mouse.move(perched.x - 120, perched.y + 60);
    await page.mouse.move(perched.x, perched.y, { steps: 10 });
    const path = await chaseButterfly(page, left);
    const farthest = Math.max(...path.map((box) => distance(centerOf(box), perched)));
    expect(farthest).toBeGreaterThan(30);
    const headline = await headlineTextBox(page);
    expect(path.filter((box) => overlaps(box, headline))).toEqual([]);
  });

  await test.step("left alone, it lands on a leaf", async () => {
    await moveCursorAway(page);
    await expect.poll(() => distanceToNearestLeaf(page, left), { timeout: 10_000 }).toBeLessThan(2);
    const landed = await bodyOf(left);
    await waitFrames(page, 30);
    expect(distance(await bodyOf(left), landed)).toBeLessThan(1.5);
  });

  expect(errors).toEqual([]);
});

test("with reduced motion the hero foliage holds still", async ({ page }) => {
  const errors = collectErrors(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openDesktopPage(page);
  await expect(butterflies(page)).toHaveCount(2);
  await expect(butterflies(page).first()).toBeVisible();
  expect(await runningAnimations(page)).toBe(0);

  const resting = await sceneDrawing(page);
  const body = await bodyOf(butterflies(page).first());
  await page.mouse.move(body.x - 120, body.y, { steps: 5 });
  await page.mouse.move(body.x + 10, body.y + 10, { steps: 10 });
  await waitFrames(page, 30);
  expect(await sceneDrawing(page)).toEqual(resting);
  expect(errors).toEqual([]);
});

test("an agent page frames its own headline the same way", async ({ page }) => {
  const errors = collectErrors(page);
  await openDesktopPage(page, "/opencode");
  await expect(butterflies(page)).toHaveCount(2);
  await expect(butterflies(page).first()).toBeVisible();
  const headline = await headlineTextBox(page);
  for (const butterfly of await butterflies(page).all()) {
    expect(overlaps(await boxOf(drawingOf(butterfly)), headline)).toBe(false);
  }
  expect(await hasPageOverflow(page)).toBe(false);
  expect(errors).toEqual([]);
});

for (const width of [1024, 390]) {
  test(`at ${width}px the hero shows no foliage and does not scroll sideways`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await waitForHydration(page);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(atmosphere(page)).toHaveCount(0);
    expect(await hasPageOverflow(page)).toBe(false);
  });
}
