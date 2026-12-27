// Pixel checks of the terminal painter, its pointer input and its input method
// in the real renderer, over terminal-regression.fixture.js. The tests share one
// window, so each starts it over in the dark theme.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import {
  connectGpuiDriver,
  scanPixels,
  type ElementCapture,
  type GpuiDriver,
  type PixelBounds,
} from "./driver-client";
import { DARK, FIND_GRID, GRADIENT_CELLS, LIGHT, gradient } from "./terminal-regression-scene";

const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const terminalFixture = process.env.PASEO_GPUI_TEST_SCENE === "terminal";
const artifacts = path.resolve(import.meta.dirname, "../../../.artifacts/gpui/terminal");
// The DECSCUSR cursor cell: the "b" of "abc".
const CURSOR = { column: 1, row: 0 };

interface Area {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

type Theme = typeof DARK;

let driver: GpuiDriver;
/** A cell of the grid in captured pixels, measured from the first row. */
let cell: { width: number; height: number };
/** Where the first row's forty colored cells are. */
let marker: PixelBounds;

const rgb = (color: number) => [color >> 16, (color >> 8) & 255, color & 255];

function near(image: ElementCapture, x: number, y: number, color: number[], tolerance = 3) {
  const offset = (y * image.width + x) * image.channels;
  return color.every((channel, i) => Math.abs(image.data[offset + i]! - channel) <= tolerance);
}

/** Cells `column` to `column + columns` of `row`, inset from shared edges. */
function cells(column: number, row: number, columns = 1, rows = 1): Area {
  return {
    x0: Math.round(column * cell.width),
    y0: row * cell.height,
    x1: Math.round((column + columns) * cell.width),
    y1: (row + rows) * cell.height,
  };
}

/** The cell a captured pixel is in, as `row:column`. */
function cellAt({ x, y }: { x: number; y: number }) {
  // The painter rounds each column's edge to a whole pixel, as `cells` does.
  const column = Math.floor(x / cell.width);
  const isNext = x >= Math.round((column + 1) * cell.width);
  return `${Math.floor(y / cell.height)}:${isNext ? column + 1 : column}`;
}

function points(area: Area) {
  const all: { x: number; y: number }[] = [];
  for (let y = area.y0; y < area.y1; y++) {
    for (let x = area.x0; x < area.x1; x++) all.push({ x, y });
  }
  return all;
}

/** Pixels that differ from `background`. */
function ink(image: ElementCapture, area: Area, background: number) {
  return points(area).filter(({ x, y }) => !near(image, x, y, rgb(background), 24));
}

function pixel(image: ElementCapture, x: number, y: number) {
  const offset = (y * image.width + x) * image.channels;
  return [...image.data.subarray(offset, offset + 3)];
}

function solid(image: ElementCapture, area: Area, color: number[]) {
  return points(area).every(({ x, y }) => near(image, x, y, color));
}

/** The lines of pixels across `area` that are inked from one side to the other. */
function fullRows(image: ElementCapture, area: Area, background: number) {
  const rows: number[] = [];
  // A cell's edge falls between two device pixels, so skip the outermost ones.
  const [x0, x1] = [area.x0 + 1, area.x1 - 1];
  for (let y = area.y0; y < area.y1; y++) {
    if (ink(image, { x0, x1, y0: y, y1: y + 1 }, background).length === x1 - x0) {
      rows.push(y - area.y0);
    }
  }
  return rows;
}

function hasFullColumn(image: ElementCapture, area: Area, background: number) {
  for (let x = area.x0; x < area.x1; x++) {
    const column = { ...area, x0: x, x1: x + 1 };
    if (ink(image, column, background).length === area.y1 - area.y0) return true;
  }
  return false;
}

/** Where the ink of one cell lies within it. */
function inkBounds(image: ElementCapture, column: number, row: number, background: number) {
  const area = cells(column, row);
  const inked = ink(image, area, background);
  expect(inked.length, `ink in cell ${column},${row}`).toBeGreaterThan(0);
  return {
    left: Math.min(...inked.map((point) => point.x)) - area.x0,
    right: Math.max(...inked.map((point) => point.x)) - area.x0,
  };
}

async function capture(testID: string) {
  return driver.captureElement((await driver.nodeWithId(testID, true)).tag);
}

async function click(testID: string) {
  await driver.click((await driver.nodeWithId(testID, true)).tag);
}

/** Whether the scene's blank cells and full blocks have the theme's colors. */
async function themed(theme: Theme) {
  const image = await capture("scene");
  return (
    solid(image, cells(70, 3, 8), rgb(theme.background)) &&
    solid(image, cells(0, 13, 30, 2), rgb(theme.foreground))
  );
}

/** The text of the node the fixture reports into. */
async function reported(testID: string) {
  return driver.getText((await driver.nodeWithId(testID, true)).tag);
}

/** Where the middle of a cell of the view's grid is in the window, `dx` cells across it. */
async function cellPoint(testID: string, column: number, row: number, dx = 0.5) {
  const [match] = await driver.query("testID", testID);
  const { x, y, width } = match!.frame;
  // Cells are measured in captured pixels, and pointers move in logical ones.
  const scale = (await capture(testID)).width / width;
  return {
    x: x + ((column + dx) * cell.width) / scale,
    y: y + ((row + 0.5) * cell.height) / scale,
  };
}

/** `over` composited on `under` at `alpha`. */
function blend(over: number, alpha: number, under: number) {
  const [top, bottom] = [rgb(over), rgb(under)];
  const [r, g, b] = top.map((channel, i) =>
    Math.round(channel * alpha + bottom[i]! * (1 - alpha)),
  ) as [number, number, number];
  return (r << 16) | (g << 8) | b;
}

async function screenshot(name: string) {
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(path.join(artifacts, `${name}.png`), (await driver.captureWindow()).bytes);
}

beforeAll(async () => {
  if (!endpoint || !terminalFixture) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token });
});

afterAll(() => driver?.close());

/** Finds the first row's colored cells and takes the cell size from them. */
async function measureGrid() {
  const magenta = (r: number, g: number, b: number) => r > 250 && g < 5 && b > 250;
  const forty = async () => scanPixels(await capture("scene"), magenta);
  // The output arrives after the first frame.
  await expect.poll(async () => (await forty()).count).toBeGreaterThan(0);
  marker = (await forty()).bounds!;
  cell = { width: marker.width / 40, height: marker.height };
}

describe.skipIf(!endpoint || !terminalFixture)("the GPUI terminal painter", () => {
  // Not in beforeAll: the driver's captures poll, which only a test may do.
  beforeEach(async () => {
    if (!cell) await measureGrid();
    await click("theme-dark");
    await click("scene");
    await expect.poll(() => themed(DARK)).toBe(true);
  });

  test("paints its grid from the top left corner", () => {
    expect([marker.minX, marker.minY]).toEqual([0, 0]);
  });

  test("fills truecolor and palette cells", async () => {
    const image = await capture("scene");
    await screenshot("dark");

    for (let column = 0; column < GRADIENT_CELLS; column++) {
      // Inset a pixel, since a cell's edge falls between two device pixels.
      const area = cells(column, 1);
      const inside = { x0: area.x0 + 1, y0: area.y0, x1: area.x1 - 1, y1: area.y1 };
      expect(solid(image, inside, gradient(column)), `background ${column}`).toBe(true);
      const block = cells(column, 2);
      expect(
        solid(image, { ...inside, y0: block.y0, y1: block.y1 }, gradient(column)),
        `block ${column}`,
      ).toBe(true);
    }
    for (const [index, color] of DARK.ansi.entries()) {
      const area = cells(index * 2, 3, 2);
      expect(solid(image, { ...area, x0: area.x0 + 1, x1: area.x1 - 1 }, rgb(color))).toBe(true);
    }
    const indexed = cells(33, 3, 2);
    expect(solid(image, { ...indexed, x0: indexed.x0 + 1, x1: indexed.x1 - 1 }, [255, 0, 0])).toBe(
      true,
    );
    expect(solid(image, cells(70, 3, 8), rgb(DARK.background))).toBe(true);
  });

  test("draws block and box characters without seams", async () => {
    const image = await capture("scene");
    const { background, foreground } = DARK;

    // Thirty by two full blocks are one rectangle.
    expect(solid(image, cells(0, 13, 30, 2), rgb(foreground))).toBe(true);
    // Upper and lower halves meet the middle of the cell and leave the rest.
    const upper = cells(0, 16, 10);
    const middle = upper.y0 + Math.round(cell.height / 2);
    expect(solid(image, { ...upper, y1: middle }, rgb(foreground))).toBe(true);
    expect(solid(image, { ...upper, y0: middle }, rgb(background))).toBe(true);
    const lower = cells(0, 17, 10);
    const half = lower.y0 + Math.round(cell.height / 2);
    expect(solid(image, { ...lower, y0: half }, rgb(foreground))).toBe(true);
    expect(solid(image, { ...lower, y1: half }, rgb(background))).toBe(true);

    // The table's rules run unbroken from the middle of one corner to the other,
    // and its stems from the top row to the bottom one.
    const span = (from: number, to: number) => ({
      x0: Math.round((from + 0.5) * cell.width),
      x1: Math.round((to + 0.5) * cell.width),
    });
    for (const row of [8, 10, 12]) {
      expect(fullRows(image, { ...cells(0, row), ...span(0, 22) }, background)).not.toEqual([]);
    }
    for (const column of [0, 11, 22]) {
      const stem = {
        ...cells(column, 8, 1, 5),
        y0: 8 * cell.height + Math.ceil(cell.height / 2),
        y1: 12 * cell.height + Math.floor(cell.height / 2),
      };
      expect(hasFullColumn(image, stem, background), `stem ${column}`).toBe(true);
    }
  });

  test("renders every cell attribute", async () => {
    const image = await capture("scene");
    const { background, foreground } = DARK;
    const word = (index: number) => ink(image, cells(index * 8, 5, 6), background).length;
    const [regular, bold, italic, dim] = [0, 1, 2, 3].map(word) as number[];

    expect(regular).toBeGreaterThan(0);
    expect(bold).toBeGreaterThan(0);
    expect(italic).toBeGreaterThan(0);
    const offsets = (index: number) =>
      ink(image, cells(index * 8, 5, 6), background)
        .map(({ x, y }) => `${x - cells(index * 8, 5).x0},${y}`)
        .join(" ");
    // Another face of the font puts ink elsewhere.
    expect(offsets(1)).not.toBe(offsets(0));
    expect(offsets(2)).not.toBe(offsets(0));
    expect(dim).toBeGreaterThan(0);
    const brightest = (index: number) =>
      Math.max(
        ...points(cells(index * 8, 5, 6)).map(
          ({ x, y }) => image.data[(y * image.width + x) * image.channels]!,
        ),
      );
    expect(brightest(3)).toBeLessThan(brightest(0) - 40);
    // Inverse: the fill is the text color.
    const inverse = cells(32, 5, 6);
    expect(solid(image, { ...inverse, y1: inverse.y0 + 1 }, rgb(foreground))).toBe(true);
    // Invisible leaves no ink.
    expect(word(5)).toBe(0);

    // Decorations over blank cells, six wide and eight apart.
    const lines = (index: number) => fullRows(image, cells(index * 8, 6, 6), background);
    const [single, double] = [lines(0), lines(1)];
    expect(single.length).toBeGreaterThan(0);
    expect(single[0]).toBeGreaterThan(cell.height / 2);
    expect(double.length).toBe(single.length * 2);
    // A wave is taller than a straight line. At 1x its middle is still unbroken.
    const inked = ink(image, cells(16, 6, 6), background);
    expect(new Set(inked.map((point) => point.y)).size).toBeGreaterThan(single.length);
    // Dotted and dashed have gaps along every line of pixels.
    for (const index of [3, 4]) {
      expect(lines(index), `decoration ${index}`).toEqual([]);
      expect(ink(image, cells(index * 8, 6, 6), background).length).toBeGreaterThan(0);
    }
    const [struck, overline] = [lines(5), lines(6)];
    expect(struck[0]).toBeGreaterThan(cell.height / 4);
    expect(struck[0]).toBeLessThan((cell.height * 3) / 4);
    expect(overline[0]).toBe(0);
    // The underline color is its own.
    const red = points(cells(16, 7, 6)).filter(({ x, y }) => near(image, x, y, [255, 0, 0], 60));
    expect(red.length).toBeGreaterThan(cell.width);
  });

  test("keeps columns in place after wide, joined and complex characters", async () => {
    const image = await capture("scene");
    const { background } = DARK;
    const narrow = inkBounds(image, 10, 18, background);
    const pipe = inkBounds(image, 12, 18, background);

    for (const [column, row] of [
      [10, 19],
      [10, 20],
      [19, 21],
    ] as const) {
      const bounds = inkBounds(image, column, row, background);
      expect(Math.abs(bounds.left - narrow.left), `X on row ${row}`).toBeLessThanOrEqual(1);
      expect(Math.abs(bounds.right - narrow.right), `X on row ${row}`).toBeLessThanOrEqual(1);
    }
    for (const row of [19, 20]) {
      expect(ink(image, cells(11, row), background)).toEqual([]);
      expect(Math.abs(inkBounds(image, 12, row, background).left - pipe.left)).toBeLessThanOrEqual(
        1,
      );
    }
    // Japanese and the emoji are drawn in their pairs of cells.
    for (const [column, row] of [
      [0, 19],
      [2, 19],
      [4, 19],
      [0, 20],
    ] as const) {
      expect(ink(image, cells(column, row, 2), background)).not.toEqual([]);
    }
  });

  test("draws each cursor shape when focused and hollow when not", async () => {
    const color = rgb(DARK.cursor);
    const area = () => cells(CURSOR.column, CURSOR.row);
    // The character in the cell can reach any pixel of it, so a block is told by
    // how much of the cell has the cursor's color.
    const edges = async () => {
      const image = await capture("cursor");
      const { x0, y0, x1, y1 } = area();
      return {
        left: solid(image, { x0, y0, x1: x0 + 1, y1 }, color),
        right: solid(image, { x0: x1 - 1, y0, x1, y1 }, color),
        top: solid(image, { x0, y0, x1, y1: y0 + 1 }, color),
        bottom: solid(image, { x0, y0: y1 - 1, x1, y1 }, color),
        filled:
          points(area()).filter(({ x, y }) => near(image, x, y, color)).length >
          points(area()).length / 2,
      };
    };
    const hollow = { left: true, right: true, top: true, bottom: true, filled: false };
    await expect.poll(edges).toEqual(hollow);

    await click("cursor-block");
    await click("cursor");
    await expect.poll(edges).toMatchObject({ filled: true });
    await screenshot("cursor-block");
    // The character under the block takes the background color.
    const block = await capture("cursor");
    expect(points(area()).some(({ x, y }) => near(block, x, y, rgb(DARK.background), 24))).toBe(
      true,
    );

    await click("cursor-bar");
    await click("cursor");
    await expect
      .poll(edges)
      .toEqual({ left: true, right: false, top: false, bottom: false, filled: false });
    await screenshot("cursor-bar");

    await click("cursor-underline");
    await click("cursor");
    await expect
      .poll(edges)
      .toEqual({ left: false, right: false, top: false, bottom: true, filled: false });
    await screenshot("cursor-underline");

    await click("scene");
    await expect.poll(edges).toEqual(hollow);
  });

  test("repaints in the new theme", async () => {
    await click("theme-light");
    await expect.poll(() => themed(LIGHT)).toBe(true);
    await screenshot("light");

    const image = await capture("scene");
    for (const [index, color] of LIGHT.ansi.entries()) {
      const area = cells(index * 2, 3, 2);
      expect(solid(image, { ...area, x0: area.x0 + 1, x1: area.x1 - 1 }, rgb(color))).toBe(true);
    }
    // Program-chosen colors do not follow the theme.
    expect(solid(image, cells(0, 0, 40), [255, 0, 255])).toBe(true);
  });
});

describe.skipIf(!endpoint || !terminalFixture)("the GPUI terminal pointer", () => {
  beforeEach(async () => {
    if (!cell) await measureGrid();
    await click("theme-dark");
    await expect.poll(() => themed(DARK)).toBe(true);
  });

  test("selects by dragging and copies with the keyboard and the context menu", async () => {
    // "abcdefghijX" on row 18.
    const [row, columns] = [18, 11];
    const before = await capture("scene");

    await driver.request("mouseDown", await cellPoint("scene", 0, row, 0.2));
    const end = await cellPoint("scene", columns - 1, row, 0.8);
    await driver.request("mouseMove", end);
    await driver.request("mouseUp", end);
    await expect.poll(() => reported("selection")).toBe("true");

    const tinted = blend(0xffffff, (DARK.selectionBackground >>> 24) / 255, DARK.background);
    const corner = (column: number) => {
      const area = cells(column, row);
      return [area.x0 + 1, area.y0 + 1] as const;
    };
    await expect
      .poll(async () => near(await capture("scene"), ...corner(0), rgb(tinted)))
      .toBe(true);
    const after = await capture("scene");
    await screenshot("selection");
    expect(near(after, ...corner(columns), rgb(DARK.background))).toBe(true);

    // The text takes the selection's color and stays where it was.
    const selected = points(cells(0, row, columns));
    const white = (image: ElementCapture) =>
      selected.some(({ x, y }) => near(image, x, y, rgb(DARK.selectionForeground), 8));
    expect([white(before), white(after)]).toEqual([false, true]);
    for (let column = 0; column < columns; column++) {
      const was = inkBounds(before, column, row, DARK.background);
      const is = inkBounds(after, column, row, tinted);
      expect(Math.abs(is.left - was.left), `column ${column}`).toBeLessThanOrEqual(1);
      expect(Math.abs(is.right - was.right), `column ${column}`).toBeLessThanOrEqual(1);
    }

    await driver.request("setClipboardText", { text: "" });
    await driver.pressKey("secondary-c");
    await expect.poll(driver.clipboardText).toBe("abcdefghijX");

    await driver.request("setClipboardText", { text: "" });
    const items = await driver.openContextMenu(await cellPoint("scene", 5, row));
    expect(items.map(({ label, enabled }) => [label, enabled])).toEqual([
      ["Copy", true],
      ["Paste", true],
      ["Select All", true],
    ]);
    await driver.chooseMenuItem(items[0]!.id);
    await expect.poll(driver.clipboardText).toBe("abcdefghijX");

    await click("scene");
    await expect.poll(() => reported("selection")).toBe("false");
  });

  test("gives clicks to a program tracking the mouse, and Shift opens the menu", async () => {
    const point = await cellPoint("mouse", 2, 1);
    const to = await cellPoint("mouse", 9, 1);
    // Button 0 clicked in the third column of the second row, then button 2 dragged
    // from there to the tenth.
    const held = "\x1b[<0;3;2M\x1b[<0;3;2m\x1b[<2;3;2M";
    const sent = JSON.stringify(`${held}\x1b[<2;10;2m`);

    await driver.request("mouseDown", point);
    await driver.request("mouseUp", point);
    await driver.request("mouseMove", point);
    await driver.request("mouseDown", { ...point, button: "right" });
    // Showing the press lays the window out again, which must not release it.
    await expect.poll(() => reported("input")).toBe(JSON.stringify(held));
    await driver.request("mouseMove", { ...to, button: "right" });
    await driver.request("mouseUp", { ...to, button: "right" });
    await expect.poll(() => reported("input")).toBe(sent);
    expect((await driver.menu()).open).toBe(false);

    // Each entry is chosen as displayed, from the menu Shift opens. Each opens on
    // its own cell: the renderer takes right presses at one point in quick
    // succession for a single press.
    let column = 2;
    const choose = async (label: string) => {
      column += 3;
      const offered = await driver.openContextMenu(await cellPoint("mouse", column, 1), {
        shift: true,
      });
      const item = offered.find((entry) => entry.label === label)!;
      expect(item.enabled, label).toBe(true);
      await driver.chooseMenuItem(item.id);
    };

    await driver.request("setClipboardText", { text: "" });
    await choose("Select All");
    await choose("Copy");
    await expect.poll(async () => (await driver.clipboardText())?.trimEnd()).toBe("mouse");

    // None of that reached the program. Pasting does.
    expect(await reported("input")).toBe(sent);
    await driver.request("setClipboardText", { text: "pasted" });
    await choose("Paste");
    await expect.poll(() => reported("input")).toBe(JSON.stringify(JSON.parse(sent) + "pasted"));
  });
});

describe.skipIf(!endpoint || !terminalFixture)("the GPUI terminal links", () => {
  beforeEach(async () => {
    if (!cell) await measureGrid();
    await click("theme-dark");
    await expect.poll(() => themed(DARK)).toBe(true);
  });

  /** Puts the pointer on a cell of the links terminal. */
  async function hover(column: number, row: number) {
    await driver.request("mouseMove", await cellPoint("links", column, row));
  }

  /** Away from the links terminal, over the blank part of the scene. */
  async function leave() {
    await driver.request("mouseMove", await cellPoint("scene", 70, 3));
  }

  /** Which rows of cells have a line all the way across `columns`, or null mid-theme. */
  async function underlines(theme: Theme, column: number, row: number, columns: number) {
    const image = await capture("links");
    // The blank last row: a frame still in the other theme reads as ink all over.
    if (!solid(image, cells(12, 3, 8), rgb(theme.background))) return null;
    return fullRows(image, cells(column, row, columns), theme.background).length > 0;
  }

  /** The pixels hovering changed, other than on an underline across the link's cells. */
  function changedBesidesUnderline(
    before: ElementCapture,
    after: ElementCapture,
    link: readonly (readonly [column: number, row: number, columns: number])[],
    background: number,
  ) {
    const underline = link.map(([column, row, columns]) => {
      const area = cells(column, row, columns);
      return { area, rows: fullRows(after, area, background) };
    });
    const underlined = ({ x, y }: { x: number; y: number }) =>
      underline.some(({ area, rows }) => x >= area.x0 && x < area.x1 && rows.includes(y - area.y0));
    const all = { x0: 0, y0: 0, x1: before.width, y1: before.height };
    return points(all).filter(
      (at) => !underlined(at) && !near(after, at.x, at.y, pixel(before, at.x, at.y), 0),
    );
  }

  test(
    "underlines the link under the pointer without moving a glyph",
    { timeout: 30_000 },
    async () => {
      // The URL, the OSC 8 link, the file and the wrapped URL, each as its cells.
      const links = [
        { at: [10, 0], rows: [[4, 0, 16]] },
        { at: [2, 1], rows: [[0, 1, 8]] },
        { at: [14, 1], rows: [[12, 1, 12]] },
        {
          at: [3, 3],
          rows: [
            [0, 2, 24],
            [0, 3, 7],
          ],
        },
      ] as const;

      for (const [theme, name] of [
        [DARK, "dark"],
        [LIGHT, "light"],
      ] as const) {
        await click(`theme-${name}`);
        await leave();
        for (const [index, link] of links.entries()) {
          const [column, row] = link.at;
          const lines = () =>
            Promise.all(
              link.rows.map(([from, at, columns]) => underlines(theme, from, at, columns)),
            );
          await expect.poll(lines).toEqual(link.rows.map(() => false));
          const before = await capture("links");

          await hover(column, row);

          await expect.poll(lines).toEqual(link.rows.map(() => true));
          const after = await capture("links");
          expect(changedBesidesUnderline(before, after, link.rows, theme.background)).toEqual([]);
          await screenshot(`link-${index}-${name}`);
          await leave();
          await expect.poll(lines).toEqual(link.rows.map(() => false));
        }
      }
    },
  );

  test("opens the link that is clicked", async () => {
    const opened = async () => JSON.parse(await reported("opened")) as string;
    const clickCell = async (column: number, row: number) => {
      await hover(column, row);
      // The click opens what is underlined, so wait for the underline.
      await expect.poll(() => underlines(DARK, column, row, 1)).toBe(true);
      const point = await cellPoint("links", column, row);
      await driver.request("mouseDown", point);
      await driver.request("mouseUp", point);
    };

    await leave();
    await clickCell(10, 0);
    await expect.poll(opened).toBe("https://paseo.sh;");
    await clickCell(2, 1);
    await expect.poll(opened).toBe("https://paseo.sh;https://docs.example;");
    await clickCell(14, 1);
    await expect.poll(opened).toBe("https://paseo.sh;https://docs.example;main src/app.ts:3;");
  });
});

describe.skipIf(!endpoint || !terminalFixture)("the GPUI terminal find", () => {
  beforeEach(async () => {
    if (!cell) await measureGrid();
    await click("theme-dark");
    await expect.poll(() => themed(DARK)).toBe(true);
  });

  const found = async () => JSON.parse(await reported("found"));
  const position = async () => {
    const result = await found();
    return result && `${result.resultIndex + 1}/${result.resultCount}`;
  };
  const marks = (image: ElementCapture, theme: Theme) => ({
    match: rgb(theme.ansi[3]!),
    current: rgb(theme.ansi[4]!),
    all: points(cells(0, 0, FIND_GRID.cols, FIND_GRID.rows)).filter(
      ({ x, y }) =>
        near(image, x, y, rgb(theme.ansi[3]!)) || near(image, x, y, rgb(theme.ansi[4]!)),
    ),
  });
  /** The cells `[column, row, columns]` outlined as each kind, in the theme's colors. */
  async function outlined(theme: Theme) {
    const image = await capture("find");
    const { match, current, all } = marks(image, theme);
    const kinds = { match: new Set<string>(), current: new Set<string>() };
    for (const point of all) {
      const { x, y } = point;
      if (near(image, x, y, match)) kinds.match.add(cellAt(point));
      else if (near(image, x, y, current)) kinds.current.add(cellAt(point));
    }
    const sorted = (set: Set<string>) =>
      [...set].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    return { match: sorted(kinds.match), current: sorted(kinds.current) };
  }
  const span = (row: number, from: number, to: number) =>
    Array.from({ length: to - from }, (_, index) => `${row}:${from + index}`);
  // "needle" after two wide characters, and the one that wraps.
  const afterWide = span(0, 4, 10);
  const wrapped = [...span(2, 17, 20), ...span(3, 0, 3)];

  test("outlines matches without moving text and follows the current one", async () => {
    const before = await capture("find");

    await click("find-needle");
    await expect.poll(position).toBe("3/3");
    await expect.poll(() => outlined(DARK)).toEqual({ match: afterWide, current: wrapped });
    const after = await capture("find");
    await screenshot("find-dark");
    // Outside the current match, only the other match's outline changed. The
    // current one is also the selection, so it is tinted and its text recolored.
    // An outline is a logical pixel wide and text is painted over it, so it is
    // found by where it is, not by its color.
    const [view] = await driver.query("testID", "find");
    const line = Math.round(after.width / view!.frame.width);
    const box = cells(4, 0, 6);
    const onOutline = ({ x, y }: { x: number; y: number }) =>
      x >= box.x0 &&
      x < box.x1 &&
      y >= box.y0 &&
      y < box.y1 &&
      (x < box.x0 + line || x >= box.x1 - line || y < box.y0 + line || y >= box.y1 - line);
    const selected = new Set(wrapped);
    const moved = points(cells(0, 0, FIND_GRID.cols, FIND_GRID.rows)).filter(
      (point) =>
        !onOutline(point) &&
        !selected.has(cellAt(point)) &&
        !near(before, point.x, point.y, pixel(after, point.x, point.y)),
    );
    expect(moved).toEqual([]);
    // Its glyphs are where they were. Text is bright, the tint and outline are not.
    const glyphs = (image: ElementCapture, row: number, column: number) => {
      const xs = points(cells(column, row))
        .filter(({ x, y }) => pixel(image, x, y)[0]! > 150)
        .map(({ x }) => x);
      return [Math.min(...xs), Math.max(...xs)] as const;
    };
    for (const [row, column] of wrapped.map((at) => at.split(":").map(Number))) {
      const [was, is] = [glyphs(before, row!, column!), glyphs(after, row!, column!)];
      expect(Math.abs(is[0] - was[0]), `left of ${row}:${column}`).toBeLessThanOrEqual(1);
      expect(Math.abs(is[1] - was[1]), `right of ${row}:${column}`).toBeLessThanOrEqual(1);
    }

    await click("find-previous");
    await expect.poll(position).toBe("2/3");
    await expect.poll(() => outlined(DARK)).toEqual({ match: wrapped, current: afterWide });

    await click("theme-light");
    await expect.poll(() => outlined(LIGHT)).toEqual({ match: wrapped, current: afterWide });
    await screenshot("find-light");

    // The oldest match is in the scrollback, and output leaves it in view.
    await click("find-previous");
    await expect.poll(position).toBe("1/3");
    const top = { match: [], current: span(0, 0, 6) };
    await expect.poll(() => outlined(LIGHT)).toEqual(top);
    await click("find-output");
    await expect.poll(position).toBe("1/4");
    await expect.poll(() => outlined(LIGHT)).toEqual(top);

    await click("find-clear");
    await expect.poll(() => outlined(LIGHT)).toEqual({ match: [], current: [] });
  });

  test("leaves Find's keystroke to the app and sends the program nothing", async () => {
    await click("find");
    await driver.pressKey("ctrl-f");
    await expect.poll(() => reported("app-keys")).toContain("ctrl+KeyF;");
    // A key the app did not claim reaches the program, so the terminal had focus.
    await driver.pressKey("ctrl-b");
    await expect.poll(async () => JSON.parse(await reported("typed"))).toBe("\x02");
  });
});

describe.skipIf(!endpoint || !terminalFixture)("the GPUI terminal input method", () => {
  beforeEach(async () => {
    if (!cell) await measureGrid();
    await click("theme-dark");
    await expect.poll(() => themed(DARK)).toBe(true);
  });

  test("underlines what is being composed and sends only what is committed", async () => {
    // The terminal node inside the sized box is what takes text.
    const { tag } = (await driver.nodeWithId("ime", true)).children![0]!;
    // Four cells after the "$ " prompt's cursor cell.
    const after = cells(3, 0, 4);
    const underlined = async (theme: Theme) => {
      const image = await capture("ime");
      // A frame still in the other theme reads as ink all over, so it is neither.
      if (!solid(image, cells(0, 1, 8), rgb(theme.background))) return null;
      return fullRows(image, after, theme.background).length > 0;
    };
    const sent = async () => JSON.parse(await reported("composed")) as string;
    await click("ime");
    await expect.poll(() => underlined(DARK)).toBe(false);

    for (const [theme, name] of [
      [DARK, "dark"],
      [LIGHT, "light"],
    ] as const) {
      await click(`theme-${name}`);
      await click("ime");
      await driver.ime(tag, [{ mark: "にほ" }, { mark: "にほんご" }]);
      await expect.poll(() => underlined(theme)).toBe(true);
      await screenshot(`preedit-${name}`);
      await driver.ime(tag, [{ mark: "" }]);
      await expect.poll(() => underlined(theme)).toBe(false);
    }
    expect(await sent()).toBe("");

    await driver.ime(tag, [{ mark: "にほんご" }]);
    // Keys that edit a composition are the input method's meanwhile.
    await driver.pressKey("left");
    await driver.pressKey("backspace");
    await driver.ime(tag, [{ commit: "日本語" }]);
    await expect.poll(sent).toBe("日本語");
    await driver.ime(tag, [{ mark: "´" }, { commit: "é" }]);
    await expect.poll(sent).toBe("日本語é");
    await expect.poll(() => underlined(LIGHT)).toBe(false);

    // Outside composition a key is sent once.
    await driver.pressKey("a");
    await driver.pressKey("enter");
    await expect.poll(sent).toBe("日本語éa\r");
  });
});

describe.skipIf(!endpoint || !terminalFixture)("the GPUI pane find input", () => {
  test("keeps focus while Enter and Shift+Enter step through matches", async () => {
    const steps = () => reported("pane-find-steps");
    await click("pane-find-open");
    const input = async () => (await driver.nodes()).find((node) => node.component === "TextInput");
    await expect.poll(input).toBeDefined();
    await driver.click((await input())!.tag);

    await driver.pressKey("enter");
    await expect.poll(steps).toBe('"next;"');
    await driver.pressKey("enter");
    await expect.poll(steps).toBe('"next;next;"');
    await driver.pressKey("shift-enter");
    await expect.poll(steps).toBe('"next;next;previous;"');

    // Escape reaches the input too, and closes the widget for the next test.
    await driver.pressKey("escape");
  });
});
