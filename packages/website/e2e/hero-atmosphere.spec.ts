import { expect, type Locator, type Page, test, waitForHydration } from "./fixtures";

// The foliage and butterflies are decorative and hidden from assistive technology, so they are
// found by test id. Their whole job is placement relative to the page, so these tests compare
// where they are drawn with the headline and with the leaves they sit on.

const DESKTOP = { width: 1440, height: 900 };
const MOCKUP_NAME =
  "Paseo desktop app with coding agents, a conversation, and a code diff open side by side";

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
  if (!box) {
    throw new Error("Expected the element to be laid out");
  }
  return box;
}

/** Both butterflies have faded in. A grounded butterfly stays in the page at zero opacity. */
async function expectButterfliesShown(page: Page) {
  await expect(butterflies(page)).toHaveCount(2);
  for (const butterfly of await butterflies(page).all()) {
    await expect
      .poll(() => butterfly.evaluate((element) => Number(getComputedStyle(element).opacity)))
      .toBeGreaterThan(0.5);
  }
}

function centerOf(box: Box): Point {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
function distance(a: Point, b: Point) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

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

/** The leaf tip closest to a butterfly's body, and how far away it is. */
interface NearestLeaf {
  leaf: Element | null;
  gap: number;
}

/**
 * Waits until the butterfly has sat on one leaf tip for `frames` painted frames in a row: its body
 * within 2px of that tip, measured together with the tip on every frame. Resolves false on timeout.
 */
async function settlesOnLeaf(
  butterfly: Locator,
  frames: number,
  timeout: number,
): Promise<boolean> {
  return butterfly.evaluate(
    (element, limits) => {
      const host = element.closest("[data-testid='hero-atmosphere']");
      const drawing = element.querySelector("svg");
      if (!host || !drawing) {
        return false;
      }
      const leaves = Array.from(host.querySelectorAll("[data-understory-perch]"));
      const nearestLeaf = () => {
        const body = drawing.getBoundingClientRect();
        const x = body.left + body.width / 2;
        const y = body.top + body.height / 2;
        let best: NearestLeaf = { leaf: null, gap: Infinity };
        for (const leaf of leaves) {
          const tip = leaf.getBoundingClientRect();
          const gap = Math.hypot(tip.left - x, tip.top - y);
          if (gap < best.gap) {
            best = { leaf, gap };
          }
        }
        return best;
      };
      return new Promise<boolean>((resolve) => {
        const deadline = performance.now() + limits.timeout;
        let seat: Element | null = null;
        let streak = 0;
        const check = () => {
          const { leaf, gap } = nearestLeaf();
          const isSeated = gap < 2 && (seat === null || leaf === seat);
          seat = gap < 2 ? leaf : null;
          streak = isSeated ? streak + 1 : 0;
          if (streak >= limits.frames) {
            resolve(true);
          } else if (performance.now() > deadline) {
            resolve(false);
          } else {
            requestAnimationFrame(check);
          }
        };
        requestAnimationFrame(check);
      });
    },
    { frames, timeout },
  );
}

/**
 * How many leaf sprays the cursor has turned away from rest, read from what the browser draws. The
 * idle breeze uses the separate `rotate` property, so it does not count.
 */
async function tiltedSprays(page: Page): Promise<number> {
  return sprays(page).evaluateAll(
    (elements) =>
      elements.filter((spray) => {
        const drawn = new DOMMatrixReadOnly(getComputedStyle(spray).transform);
        return Math.abs(Math.atan2(drawn.b, drawn.a)) > 0.0001;
      }).length,
  );
}

/** Sweeps the cursor quickly back and forth through the left foliage, brushing its sprays. */
async function brushLeftFoliage(page: Page) {
  for (const y of [180, 260, 340, 420, 500]) {
    await page.mouse.move(24, y);
    await page.mouse.move(280, y + 20, { steps: 6 });
  }
}

function sprays(page: Page) {
  return atmosphere(page).locator("[data-understory-spray]");
}

/** One leg of a cursor path: where it ends and how many moves it takes to get there. */
interface Leg {
  x: number;
  y: number;
  steps: number;
}

/** A cursor path over the header, across the headline, down to the mockup and along its edges. */
async function pageChromeSweep(page: Page): Promise<Leg[]> {
  const headline = await headlineTextBox(page);
  const mockup = await boxOf(page.getByRole("img", { name: MOCKUP_NAME, exact: true }));
  return [
    { x: DESKTOP.width / 2, y: 30, steps: 1 },
    { x: headline.x + 20, y: headline.y + headline.height / 2, steps: 20 },
    { x: headline.x + headline.width - 20, y: headline.y + 40, steps: 20 },
    { x: DESKTOP.width / 2, y: 760, steps: 20 },
    // Beside the foliage that runs behind the mockup.
    { x: mockup.x + 6, y: mockup.y + 6, steps: 10 },
    { x: mockup.x + 6, y: mockup.y + 240, steps: 20 },
    { x: mockup.x + mockup.width - 6, y: mockup.y + 6, steps: 20 },
    { x: mockup.x + mockup.width - 6, y: mockup.y + 240, steps: 20 },
  ];
}

async function switchToLightTheme(page: Page) {
  await page.getByRole("button", { name: "Switch to light theme" }).first().click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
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
    await expectButterfliesShown(page);
    expect(await hasPageOverflow(page)).toBe(false);
  });

  const left = butterflies(page).first();
  const perched = await bodyOf(left);

  await test.step("sweeping across the header, headline and mockup disturbs nothing", async () => {
    for (const leg of await pageChromeSweep(page)) {
      await page.mouse.move(leg.x, leg.y, { steps: leg.steps });
      expect(distance(await bodyOf(left), perched)).toBeLessThan(3);
      expect(await tiltedSprays(page)).toBe(0);
    }
  });

  await test.step("the page under the foliage still takes clicks", async () => {
    await switchToLightTheme(page);
    await expectButterfliesShown(page);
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
    expect(await settlesOnLeaf(left, 30, 10_000)).toBe(true);
  });

  await test.step("turning on reduced motion mid-swing puts the leaves at rest for good", async () => {
    const drawn = await sprays(page).count();
    await brushLeftFoliage(page);
    await expect.poll(() => tiltedSprays(page)).toBeGreaterThan(0);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(() => tiltedSprays(page)).toBe(0);
    await expect(sprays(page)).toHaveCount(drawn);
    await expectButterfliesShown(page);
    await brushLeftFoliage(page);
    expect(await tiltedSprays(page)).toBe(0);
  });

  expect(errors).toEqual([]);
});

test("with reduced motion the hero foliage holds still", async ({ page }) => {
  const errors = collectErrors(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openDesktopPage(page);
  await expectButterfliesShown(page);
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
  await expectButterfliesShown(page);
  const headline = await headlineTextBox(page);
  for (const butterfly of await butterflies(page).all()) {
    expect(overlaps(await boxOf(drawingOf(butterfly)), headline)).toBe(false);
  }
  expect(await hasPageOverflow(page)).toBe(false);
  expect(errors).toEqual([]);
});

test("the landing page stays usable when the artwork fails to download", async ({ page }) => {
  // The built site serves a hashed chunk; the dev server serves the module itself.
  const artwork = /\/scene-view(-[^/]*\.js|\.tsx)(\?.*)?$/;
  await page.route(artwork, (route) => route.abort());
  const downloadFailed = page.waitForEvent("requestfailed", (request) =>
    artwork.test(request.url()),
  );
  await openDesktopPage(page);
  await downloadFailed;
  await switchToLightTheme(page);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByRole("img", { name: MOCKUP_NAME, exact: true })).toBeVisible();
  await expect(atmosphere(page)).toHaveCount(0);
});

for (const width of [1100, 390]) {
  test(`narrowing the page to ${width}px removes the foliage without sideways scroll`, async ({
    page,
  }) => {
    await openDesktopPage(page);
    await expectButterfliesShown(page);
    await page.setViewportSize({ width, height: 900 });
    await expect(atmosphere(page)).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    expect(await hasPageOverflow(page)).toBe(false);
  });
}
