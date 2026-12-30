import { describe, expect, it } from "vitest";
import { paintScene, type DiffScene, type SceneCanvas, type SceneView } from "./scene";

interface Painted {
  what: string;
  x: number;
  y: number;
  clip?: { left: number; right: number };
}

/** A canvas that reports where each picture and fill lands on screen. */
function createTestCanvas(): SceneCanvas<string, string> & { painted: Painted[] } {
  let state: { x: number; y: number; clip?: Painted["clip"] } = { x: 0, y: 0 };
  const stack: (typeof state)[] = [];
  const painted: Painted[] = [];
  const paint = (what: string, y = 0) =>
    painted.push({ what, x: state.x, y: state.y + y, ...(state.clip ? { clip: state.clip } : {}) });
  return {
    painted,
    save: () => void stack.push(state),
    restore: () => {
      state = stack.pop()!;
    },
    translate: (x, y) => {
      state = { ...state, x: state.x + x, y: state.y + y };
    },
    clipRect: (rect) => {
      state = { ...state, clip: { left: state.x + rect.x, right: state.x + rect.x + rect.width } };
    },
    drawRect: (rect, fill) => void paint(fill, rect.y),
    drawPicture: (picture) => void paint(picture),
  };
}

const HEADER = 30;

/** Two files, 0–530 and 530–760, the first with two chunks. */
const scene: DiffScene<string> = {
  width: 400,
  wrapLines: false,
  files: [
    {
      path: "a.ts",
      top: 0,
      headerHeight: HEADER,
      bottom: 530,
      header: "a header",
      chunks: [
        {
          offset: 0,
          height: 300,
          fixed: "a0 fixed",
          code: [{ picture: "a0 code", left: 40, width: 360 }],
        },
        {
          offset: 300,
          height: 200,
          fixed: "a1 fixed",
          code: [{ picture: "a1 code", left: 40, width: 360 }],
        },
      ],
    },
    {
      path: "b.ts",
      top: 530,
      headerHeight: HEADER,
      bottom: 760,
      header: "b header",
      chunks: [
        {
          offset: 0,
          height: 200,
          fixed: "b0 fixed",
          code: [{ picture: "b0 code", left: 40, width: 360 }],
        },
      ],
    },
  ],
};

function paintedFrom(
  view: Partial<SceneView<string>>,
  overrides: Partial<DiffScene<string>> = {},
): Painted[] {
  const canvas = createTestCanvas();
  paintScene(
    canvas,
    { ...scene, ...overrides },
    {
      top: 0,
      height: 400,
      pixelRatio: 1,
      horizontalOffsets: {},
      activePath: null,
      headerPaint: "header fill",
      activeHeaderPaint: "active fill",
      ...view,
    },
  );
  return canvas.painted;
}

function yOf(items: Painted[], what: string): number | undefined {
  return items.find((item) => item.what === what)?.y;
}

describe("paintScene", () => {
  it("paints the visible chunks in place, and the header over them", () => {
    expect(paintedFrom({ top: 0, height: 200 })).toEqual([
      { what: "a0 fixed", x: 0, y: 30 },
      { what: "a0 code", x: 0, y: 30, clip: { left: 40, right: 400 } },
      { what: "header fill", x: 0, y: 0 },
      { what: "a header", x: 0, y: 0 },
    ]);
  });

  it("pins the header while its file scrolls beneath it", () => {
    const items = paintedFrom({ top: 100 });
    expect(yOf(items, "a0 fixed")).toBe(-70);
    expect(yOf(items, "a header")).toBe(0);
  });

  it("keeps the active pinned header on top at y = 0 while the next header slides underneath", () => {
    const items = paintedFrom({ top: 510 });
    expect(yOf(items, "a header")).toBe(0);
    expect(yOf(items, "b header")).toBe(20);
    const headers = items.filter((item) => item.what.endsWith("header")).map((item) => item.what);
    // Non-pinned incoming header paints BEFORE the active pinned header so it tucks cleanly behind
    // the pinned header's opaque background and bottom border.
    expect(headers).toEqual(["b header", "a header"]);
    const bHeaderIndex = items.findIndex((item) => item.what === "b header");
    const aHeaderIndex = items.findIndex((item) => item.what === "a header");
    const bHeaderFill = items[bHeaderIndex - 1];
    const aHeaderFill = items[aHeaderIndex - 1];
    expect(bHeaderFill).toEqual({ what: "header fill", x: 0, y: 20 });
    expect(aHeaderFill).toEqual({ what: "header fill", x: 0, y: 0 });
    expect(aHeaderIndex).toBeGreaterThan(bHeaderIndex);
  });

  it("culls an incoming header completely tucked behind the active pinned header at the same snapped pixel", () => {
    // At DPR 3.5, 529.99 dp rounds to the same device pixel as 530 dp (1855 px).
    const items = paintedFrom({ top: 529.99, pixelRatio: 3.5 });
    const headers = items.filter((item) => item.what.endsWith("header"));
    expect(headers.map((item) => item.what)).toEqual(["a header"]);
    expect(headers[0]?.y).toBe(0);
  });

  it("positions headers accurately at mid-handoff and earlier offsets", () => {
    const mid = paintedFrom({ top: 515 });
    expect(yOf(mid, "a header")).toBe(0);
    expect(yOf(mid, "b header")).toBe(15);

    const backedUp = paintedFrom({ top: 505 });
    expect(yOf(backedUp, "a header")).toBe(0);
    expect(yOf(backedUp, "b header")).toBe(25);
  });

  it("keeps consecutive short files underneath the sole active pinned header at y = 0", () => {
    const files = [
      { ...scene.files[0]!, top: 0, bottom: 48, chunks: [] },
      { ...scene.files[1]!, top: 48, bottom: 96, chunks: [] },
      { path: "c.ts", top: 96, headerHeight: HEADER, bottom: 160, header: "c header", chunks: [] },
    ];
    const items = paintedFrom({ top: 30 }, { files });
    expect(yOf(items, "a header")).toBe(0);
    expect(yOf(items, "b header")).toBe(18);
    expect(yOf(items, "c header")).toBe(66);
    expect(items.filter((item) => item.what.endsWith("header")).map((item) => item.what)).toEqual([
      "b header",
      "c header",
      "a header",
    ]);
  });

  it("hands over at the exact offset one file ends", () => {
    expect(
      paintedFrom({ top: 530 })
        .map((item) => item.what)
        .filter((what) => what.endsWith("header")),
    ).toEqual(["b header"]);
  });

  it("moves headers and code together under a rubber-band overscroll", () => {
    const items = paintedFrom({ top: -50 });
    expect(yOf(items, "a header")).toBe(50);
    expect(yOf(items, "a0 fixed")).toBe(80);
  });

  it("slides one file's code sideways under its fixed column", () => {
    const items = paintedFrom({ top: 400, horizontalOffsets: { "a.ts": 120 } });
    expect(items.filter((item) => item.what.endsWith("code"))).toEqual([
      { what: "a1 code", x: -120, y: -70, clip: { left: 40, right: 400 } },
      { what: "b0 code", x: 0, y: 160, clip: { left: 40, right: 400 } },
    ]);
    expect(items.find((item) => item.what === "a1 fixed")?.x).toBe(0);
  });

  it("slides both columns of a split diff inside their own halves", () => {
    const [a] = scene.files;
    const items = paintedFrom(
      { horizontalOffsets: { "a.ts": 50 } },
      {
        files: [
          {
            ...a!,
            chunks: [
              {
                offset: 0,
                height: 500,
                fixed: "fixed",
                code: [
                  { picture: "left", left: 40, width: 160 },
                  { picture: "right", left: 240, width: 160 },
                ],
              },
            ],
          },
        ],
      },
    );
    expect(items.filter((item) => item.clip)).toEqual([
      { what: "left", x: -50, y: 30, clip: { left: 40, right: 200 } },
      { what: "right", x: -50, y: 30, clip: { left: 240, right: 400 } },
    ]);
  });

  it("ignores a saved sideways offset while lines wrap", () => {
    const items = paintedFrom({ horizontalOffsets: { "a.ts": 120 } }, { wrapLines: true });
    expect(items.find((item) => item.what === "a0 code")?.x).toBe(0);
  });

  it("highlights the pressed header", () => {
    const fills = paintedFrom({ top: 400, activePath: "b.ts" })
      .map((item) => item.what)
      .filter((what) => what.endsWith("fill"));
    // Non-pinned b.ts paints before pinned a.ts.
    expect(fills).toEqual(["active fill", "header fill"]);
  });

  // Each boundary puts a file on half a device pixel at that density.
  it.each([
    { pixelRatio: 2.625, boundary: 532, distance: 1318 },
    { pixelRatio: 2.75, boundary: 531, distance: 1377 },
    { pixelRatio: 3.5, boundary: 531, distance: 1754 },
  ])(
    "keeps neighbouring files the same distance apart while scrolling at density $pixelRatio",
    ({ pixelRatio, boundary, distance }) => {
      const [a, b] = scene.files;
      const files = [
        { ...a!, bottom: boundary },
        { ...b!, top: boundary, bottom: boundary + 230 },
      ];
      const distances = new Set<number>();
      for (let pixel = 150 * pixelRatio; pixel < 300 * pixelRatio; pixel += 1) {
        // Android scrolls by whole device pixels and reports them as a 32-bit float.
        const top = Math.fround(Math.ceil(pixel) / pixelRatio);
        const items = paintedFrom({ top, pixelRatio }, { files });
        const between = yOf(items, "b header")! - yOf(items, "a0 fixed")!;
        distances.add(Math.round(between * pixelRatio));
      }
      expect([...distances]).toEqual([distance]);
    },
  );

  it("lands bodies and headers on whole device pixels", () => {
    const items = paintedFrom({ top: 100.13, pixelRatio: 2.625 });
    for (const what of ["a0 fixed", "a header"]) {
      const pixels = yOf(items, what)! * 2.625;
      expect(pixels).toBeCloseTo(Math.round(pixels), 9);
    }
  });
});
