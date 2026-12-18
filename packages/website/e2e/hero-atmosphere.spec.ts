import { expect, type Locator, type Page, test, waitForHydration } from "./fixtures";

// The foliage and butterflies are decorative and hidden from assistive technology, so they are
// found by test id. Their whole job is placement relative to the page, so these tests compare
// their boxes with the headline's.

const DESKTOP = { width: 1440, height: 900 };

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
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

async function openHomepage(page: Page) {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize(DESKTOP);
  await page.goto("/");
  await waitForHydration(page);
}

function atmosphere(page: Page) {
  return page.getByTestId("hero-atmosphere");
}

function butterflies(page: Page) {
  return page.getByTestId("hero-butterfly");
}

async function boxOf(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return box as Box;
}

const centerOf = (box: Box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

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

/** Follows the butterfly with the cursor for a while, and returns every box it flew through. */
async function chaseButterfly(page: Page, butterfly: Locator): Promise<Box[]> {
  const path: Box[] = [];
  for (let i = 0; i < 40; i++) {
    const box = await boxOf(butterfly);
    path.push(box);
    const { x, y } = centerOf(box);
    await page.mouse.move(x + Math.cos(i / 4) * 30, y + Math.sin(i / 4) * 30, { steps: 3 });
  }
  return path;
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
  await openHomepage(page);

  await test.step("draws two butterflies in the foliage without widening the page", async () => {
    await expect(atmosphere(page)).toBeAttached();
    await expect(butterflies(page)).toHaveCount(2);
    await expect(butterflies(page).first()).toBeVisible();
    expect(await hasPageOverflow(page)).toBe(false);
  });

  const left = butterflies(page).first();
  const perched = await boxOf(left);

  await test.step("sweeping across the header, headline and mockup disturbs nothing", async () => {
    const headline = await headlineTextBox(page);
    await page.mouse.move(DESKTOP.width / 2, 30);
    await page.mouse.move(headline.x + 20, headline.y + headline.height / 2, { steps: 20 });
    await page.mouse.move(headline.x + headline.width - 20, headline.y + 40, { steps: 20 });
    await page.mouse.move(DESKTOP.width / 2, 760, { steps: 20 });
    const after = await boxOf(left);
    expect(Math.hypot(after.x - perched.x, after.y - perched.y)).toBeLessThan(3);
  });

  await test.step("the page under the foliage still takes clicks", async () => {
    await page.getByRole("button", { name: "Switch to light theme" }).first().click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(butterflies(page).first()).toBeVisible();
  });

  await test.step("a chased butterfly dodges beside the headline, never across it", async () => {
    const { x, y } = centerOf(perched);
    await page.mouse.move(x - 120, y + 60);
    await page.mouse.move(x, y, { steps: 10 });
    const path = await chaseButterfly(page, left);
    const farthest = Math.max(
      ...path.map((box) => Math.hypot(box.x - perched.x, box.y - perched.y)),
    );
    expect(farthest).toBeGreaterThan(30);
    const headline = await headlineTextBox(page);
    expect(path.filter((box) => overlaps(box, headline))).toEqual([]);
  });

  await test.step("left alone, it settles on a leaf again", async () => {
    const headline = await headlineTextBox(page);
    await page.mouse.move(headline.x + headline.width / 2, headline.y + headline.height / 2, {
      steps: 5,
    });
    await expect
      .poll(
        async () => {
          const before = await boxOf(left);
          await page.waitForTimeout(400);
          const after = await boxOf(left);
          return Math.hypot(after.x - before.x, after.y - before.y);
        },
        { timeout: 10_000 },
      )
      .toBeLessThan(1);
  });

  expect(errors).toEqual([]);
});

test("with reduced motion the hero foliage holds still", async ({ page }) => {
  const errors = collectErrors(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openHomepage(page);
  await expect(butterflies(page)).toHaveCount(2);
  await expect(butterflies(page).first()).toBeVisible();
  expect(await runningAnimations(page)).toBe(0);

  const left = butterflies(page).first();
  const resting = await left.getAttribute("style");
  const { x, y } = centerOf(await boxOf(left));
  await page.mouse.move(x - 80, y, { steps: 5 });
  await page.mouse.move(x + 10, y + 10, { steps: 10 });
  await page.waitForTimeout(500);
  expect(await left.getAttribute("style")).toBe(resting);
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
