// Electron's guest CDP `Page.captureScreenshot` ignores `captureBeyondViewport`
// and repeats the painted viewport below the fold. Capture the page one viewport
// at a time instead, scrolling the guest to each tile and copying its pixels into
// one bitmap, then put the guest's scroll position and temporary styles back.

export interface FullPageCaptureImage {
  getSize(): { width: number; height: number };
  toBitmap(): Uint8Array;
  toPNG(): Uint8Array;
}

export interface FullPageCaptureTarget {
  executeJavaScript(code: string): Promise<unknown>;
  invalidate(): void;
  sendDebugCommand(command: string, params?: Record<string, unknown>): Promise<unknown>;
  createImageFromPng(dataBase64: string): FullPageCaptureImage;
  createImageFromBitmap(
    bitmap: Uint8Array,
    size: { width: number; height: number },
  ): FullPageCaptureImage;
}

export class FullPageCaptureUnsupportedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "FullPageCaptureUnsupportedError";
  }
}

export class FullPageCaptureAbortedError extends Error {
  public constructor() {
    super("Full-page screenshot was aborted.");
    this.name = "FullPageCaptureAbortedError";
  }
}

export interface FullPageCaptureOptions {
  signal?: AbortSignal;
  // Lets the caller restore the guest page without waiting for the capture promise,
  // which can stay pending on an animation-frame or CDP call that never settles.
  onRestoreReady?: (restore: () => Promise<void>) => void;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new FullPageCaptureAbortedError();
  }
}

interface Size {
  width: number;
  height: number;
}

interface Point {
  x: number;
  y: number;
}

const MAX_FULL_PAGE_TILES = 128;
const MAX_FULL_PAGE_BITMAP_BYTES = 128 * 1024 * 1024;
const MAX_TILE_ATTEMPTS = 3;
const SCROLL_EPSILON = 1;
const WAIT_FOR_PAINT_SCRIPT =
  "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))";

function readFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new FullPageCaptureUnsupportedError(`${label} returned invalid data.`);
  }
  return value;
}

function readScroll(value: unknown): Point {
  const record = (value ?? {}) as { x?: unknown; y?: unknown };
  return {
    x: readFiniteNumber(record.x, "Browser scroll position"),
    y: readFiniteNumber(record.y, "Browser scroll position"),
  };
}

function beginScript(token: string): string {
  return `(() => {
    const style = document.createElement("style");
    style.textContent = ":root, body { overflow: auto !important; scroll-behavior: auto !important; scroll-snap-type: none !important; overflow-anchor: none !important; } ::-webkit-scrollbar { display: none !important; }";
    document.documentElement.appendChild(style);
    const state = { style, fixed: [], sticky: [], scrollX, scrollY };
    for (const element of document.querySelectorAll("*")) {
      const position = getComputedStyle(element).position;
      if (position === "fixed") {
        state.fixed.push({
          element,
          visibility: element.style.getPropertyValue("visibility"),
          priority: element.style.getPropertyPriority("visibility"),
        });
      } else if (position === "sticky" || position === "-webkit-sticky") {
        state.sticky.push({ element, style: element.getAttribute("style") });
        element.style.setProperty("position", "relative", "important");
        for (const property of ["top", "right", "bottom", "left"]) {
          element.style.setProperty(property, "auto", "important");
        }
      }
    }
    globalThis[${JSON.stringify(token)}] = state;
    return { width: innerWidth, height: innerHeight, x: scrollX, y: scrollY };
  })()`;
}

function endScript(token: string): string {
  return `(() => {
    const state = globalThis[${JSON.stringify(token)}];
    if (!state) return false;
    const scrollingElement = document.scrollingElement ?? document.documentElement;
    scrollingElement.scrollLeft = state.scrollX;
    scrollingElement.scrollTop = state.scrollY;
    for (const entry of state.fixed) {
      if (entry.visibility) {
        entry.element.style.setProperty("visibility", entry.visibility, entry.priority);
      } else {
        entry.element.style.removeProperty("visibility");
      }
    }
    for (const entry of state.sticky) {
      if (entry.style === null) entry.element.removeAttribute("style");
      else entry.element.setAttribute("style", entry.style);
    }
    state.style.remove();
    delete globalThis[${JSON.stringify(token)}];
    return true;
  })()`;
}

function fixedVisibilityScript(token: string, visible: boolean): string {
  const apply = visible
    ? `if (entry.visibility) entry.element.style.setProperty("visibility", entry.visibility, entry.priority);
       else entry.element.style.removeProperty("visibility");`
    : `entry.element.style.setProperty("visibility", "hidden", "important");`;
  return `(() => {
    const state = globalThis[${JSON.stringify(token)}];
    if (!state) return false;
    for (const entry of state.fixed) { ${apply} }
    return true;
  })()`;
}

function scrollToScript(position: Point): string {
  return `(() => {
    const scrollingElement = document.scrollingElement ?? document.documentElement;
    scrollingElement.scrollLeft = ${position.x};
    scrollingElement.scrollTop = ${position.y};
    return { x: scrollingElement.scrollLeft, y: scrollingElement.scrollTop };
  })()`;
}

function readScrollScript(): string {
  return `(() => {
    const scrollingElement = document.scrollingElement ?? document.documentElement;
    return { x: scrollingElement.scrollLeft, y: scrollingElement.scrollTop };
  })()`;
}

function hasPaintedPixels(image: FullPageCaptureImage): boolean {
  const bitmap = image.toBitmap();
  for (let alpha = 3; alpha < bitmap.length; alpha += 4) {
    if (bitmap[alpha] !== 0) return true;
  }
  return false;
}

function scrollCoversTile(input: {
  actual: Point;
  target: Point;
  viewport: Size;
  content: Size;
}): boolean {
  const right = Math.min(input.target.x + input.viewport.width, input.content.width);
  const bottom = Math.min(input.target.y + input.viewport.height, input.content.height);
  return (
    input.actual.x <= input.target.x + SCROLL_EPSILON &&
    input.actual.y <= input.target.y + SCROLL_EPSILON &&
    input.actual.x + input.viewport.width >= right - SCROLL_EPSILON &&
    input.actual.y + input.viewport.height >= bottom - SCROLL_EPSILON
  );
}

function copyTile(input: {
  output: Uint8Array;
  outputWidth: number;
  content: Size;
  viewport: Size;
  target: Point;
  actual: Point;
  tile: FullPageCaptureImage;
  scale: Point;
}): void {
  const tileSize = input.tile.getSize();
  const left = Math.round(input.target.x * input.scale.x);
  const top = Math.round(input.target.y * input.scale.y);
  const width =
    Math.round(
      Math.min(input.target.x + input.viewport.width, input.content.width) * input.scale.x,
    ) - left;
  const height =
    Math.round(
      Math.min(input.target.y + input.viewport.height, input.content.height) * input.scale.y,
    ) - top;
  // The scroll readback allows a one-pixel overshoot; clamp so a fractional scale cannot go negative.
  const sourceLeft = Math.max(0, Math.round((input.target.x - input.actual.x) * input.scale.x));
  const sourceTop = Math.max(0, Math.round((input.target.y - input.actual.y) * input.scale.y));
  if (
    sourceLeft < 0 ||
    sourceTop < 0 ||
    sourceLeft + width > tileSize.width ||
    sourceTop + height > tileSize.height
  ) {
    throw new FullPageCaptureUnsupportedError(
      "The page prevented the requested full-page scroll position.",
    );
  }
  const bitmap = input.tile.toBitmap();
  if (bitmap.length < tileSize.width * tileSize.height * 4) {
    throw new FullPageCaptureUnsupportedError(
      "Full-page screenshot tile returned incomplete pixels.",
    );
  }
  for (let row = 0; row < height; row += 1) {
    const source = ((sourceTop + row) * tileSize.width + sourceLeft) * 4;
    const destination = ((top + row) * input.outputWidth + left) * 4;
    input.output.set(bitmap.subarray(source, source + width * 4), destination);
  }
}

async function captureTile(input: {
  target: FullPageCaptureTarget;
  token: string;
  position: Point;
  viewport: Size;
  content: Size;
  signal?: AbortSignal;
}): Promise<{ image: FullPageCaptureImage; actual: Point }> {
  for (let attempt = 0; attempt < MAX_TILE_ATTEMPTS; attempt += 1) {
    throwIfAborted(input.signal);
    const firstTile = input.position.x === 0 && input.position.y === 0;
    await input.target.executeJavaScript(fixedVisibilityScript(input.token, firstTile));
    throwIfAborted(input.signal);
    await input.target.executeJavaScript(scrollToScript(input.position));
    throwIfAborted(input.signal);
    await input.target.executeJavaScript(WAIT_FOR_PAINT_SCRIPT);
    throwIfAborted(input.signal);
    const actual = readScroll(await input.target.executeJavaScript(readScrollScript()));
    throwIfAborted(input.signal);
    if (
      !scrollCoversTile({
        actual,
        target: input.position,
        viewport: input.viewport,
        content: input.content,
      })
    ) {
      continue;
    }
    input.target.invalidate();
    const result = (await input.target.sendDebugCommand("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    })) as { data?: unknown };
    throwIfAborted(input.signal);
    if (typeof result?.data !== "string" || result.data.length === 0) {
      throw new Error("Page.captureScreenshot returned no painted frame");
    }
    const after = readScroll(await input.target.executeJavaScript(readScrollScript()));
    throwIfAborted(input.signal);
    if (
      Math.abs(after.x - actual.x) > SCROLL_EPSILON ||
      Math.abs(after.y - actual.y) > SCROLL_EPSILON
    ) {
      continue;
    }
    const image = input.target.createImageFromPng(result.data);
    if (!hasPaintedPixels(image)) {
      throw new Error("Page.captureScreenshot returned no painted frame");
    }
    return { image, actual };
  }
  throw new FullPageCaptureUnsupportedError(
    "The page did not stay at the requested full-page scroll position.",
  );
}

interface CaptureGeometry {
  viewport: Size;
  content: Size;
  columns: number;
  rows: number;
}

async function openCapture(
  target: FullPageCaptureTarget,
  token: string,
  signal?: AbortSignal,
): Promise<CaptureGeometry> {
  throwIfAborted(signal);
  const page = (await target.executeJavaScript(beginScript(token))) as {
    width?: unknown;
    height?: unknown;
    x?: unknown;
    y?: unknown;
  };
  throwIfAborted(signal);
  const viewport: Size = {
    width: Math.ceil(readFiniteNumber(page?.width, "Page viewport")),
    height: Math.ceil(readFiniteNumber(page?.height, "Page viewport")),
  };
  if (viewport.width <= 0 || viewport.height <= 0) {
    throw new FullPageCaptureUnsupportedError("The page has no viewport size.");
  }
  readScroll({ x: page?.x, y: page?.y });
  const metrics = (await target.sendDebugCommand("Page.getLayoutMetrics")) as {
    cssContentSize?: Partial<Size>;
    contentSize?: Partial<Size>;
  };
  throwIfAborted(signal);
  const contentSize = metrics.cssContentSize ?? metrics.contentSize ?? {};
  const content: Size = {
    width: Math.ceil(readFiniteNumber(contentSize.width, "Page.getLayoutMetrics")),
    height: Math.ceil(readFiniteNumber(contentSize.height, "Page.getLayoutMetrics")),
  };
  const columns = Math.ceil(content.width / viewport.width);
  const rows = Math.ceil(content.height / viewport.height);
  if (columns * rows > MAX_FULL_PAGE_TILES) {
    throw new FullPageCaptureUnsupportedError(
      `Full-page screenshot requires ${columns * rows} tiles; the maximum is ${MAX_FULL_PAGE_TILES}.`,
    );
  }
  return { viewport, content, columns, rows };
}

function validScale(scale: Point): boolean {
  return (
    Number.isFinite(scale.x) &&
    Number.isFinite(scale.y) &&
    scale.x > 0 &&
    scale.y > 0 &&
    Math.abs(scale.x - scale.y) <= 0.01
  );
}

function createOutputBitmap(content: Size, scale: Point): { output: Uint8Array; size: Size } {
  const size = {
    width: Math.round(content.width * scale.x),
    height: Math.round(content.height * scale.y),
  };
  const byteLength = size.width * size.height * 4;
  if (
    !Number.isSafeInteger(byteLength) ||
    byteLength <= 0 ||
    byteLength > MAX_FULL_PAGE_BITMAP_BYTES
  ) {
    throw new FullPageCaptureUnsupportedError(
      `Full-page screenshot bitmap requires ${Math.ceil(byteLength / 1024 / 1024)} MiB; the maximum is ${MAX_FULL_PAGE_BITMAP_BYTES / 1024 / 1024} MiB.`,
    );
  }
  return { output: new Uint8Array(byteLength), size };
}

async function captureTiles(
  target: FullPageCaptureTarget,
  token: string,
  geometry: CaptureGeometry,
  signal?: AbortSignal,
): Promise<FullPageCaptureImage> {
  let output: Uint8Array | null = null;
  let outputSize: Size = { width: 0, height: 0 };
  let scale: Point | null = null;
  for (let row = 0; row < geometry.rows; row += 1) {
    for (let column = 0; column < geometry.columns; column += 1) {
      throwIfAborted(signal);
      const position = {
        x: column * geometry.viewport.width,
        y: row * geometry.viewport.height,
      };
      const tile = await captureTile({
        target,
        token,
        position,
        viewport: geometry.viewport,
        content: geometry.content,
        signal,
      });
      const tileSize = tile.image.getSize();
      const tileScale = {
        x: tileSize.width / geometry.viewport.width,
        y: tileSize.height / geometry.viewport.height,
      };
      if (!scale) {
        if (!validScale(tileScale)) {
          throw new FullPageCaptureUnsupportedError(
            "Full-page screenshot returned an invalid pixel scale.",
          );
        }
        scale = tileScale;
        const created = createOutputBitmap(geometry.content, scale);
        output = created.output;
        outputSize = created.size;
      }
      if (
        !output ||
        tileSize.width !== Math.round(geometry.viewport.width * scale.x) ||
        tileSize.height !== Math.round(geometry.viewport.height * scale.y)
      ) {
        throw new FullPageCaptureUnsupportedError(
          "Full-page screenshot tile dimensions changed during capture.",
        );
      }
      copyTile({
        output,
        outputWidth: outputSize.width,
        content: geometry.content,
        viewport: geometry.viewport,
        target: position,
        actual: tile.actual,
        tile: tile.image,
        scale,
      });
    }
  }
  throwIfAborted(signal);
  if (!output) throw new FullPageCaptureUnsupportedError("Full-page screenshot produced no tiles.");
  return target.createImageFromBitmap(output, outputSize);
}

export async function captureFullPage(
  target: FullPageCaptureTarget,
  options?: FullPageCaptureOptions,
): Promise<FullPageCaptureImage> {
  const token = `__paseoFullPageCapture_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  let restorePromise: Promise<void> | null = null;
  const restore = (): Promise<void> => {
    restorePromise ??= (async () => {
      try {
        await target.executeJavaScript(endScript(token));
      } catch {
        // Navigation can drop the capture state with the old document.
      }
    })();
    return restorePromise;
  };
  options?.onRestoreReady?.(restore);
  try {
    throwIfAborted(options?.signal);
    const geometry = await openCapture(target, token, options?.signal);
    throwIfAborted(options?.signal);
    await target.executeJavaScript(WAIT_FOR_PAINT_SCRIPT);
    throwIfAborted(options?.signal);
    const image = await captureTiles(target, token, geometry, options?.signal);
    throwIfAborted(options?.signal);
    return image;
  } finally {
    await restore();
  }
}
