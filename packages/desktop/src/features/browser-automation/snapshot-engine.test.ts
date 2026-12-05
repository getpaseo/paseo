import { describe, expect, it } from "vitest";
import { FrameGoneError, type ChildFrame } from "./frames.js";
import {
  BrowserSnapshotEngine,
  SnapshotNavigatedError,
  type BrowserRefTargetResult,
  type SnapshotPage,
} from "./snapshot-engine.js";

class SnapshotFixture implements SnapshotPage {
  public currentUrl = "https://example.com/form";
  public actionResult: unknown = { ok: true };
  public alreadyTruncated = false;
  public snapshotNodes: unknown[] = [
    {
      kind: "role",
      role: "heading",
      name: "Settings",
      tagName: "h1",
      attributes: ["level=1"],
      children: [],
    },
    { kind: "text", text: "Connected as Maya" },
    {
      kind: "role",
      role: "button",
      name: "Save changes",
      tagName: "button",
      attributes: [],
      ref: "@e1",
      children: [],
    },
  ];

  public getURL(): string {
    return this.currentUrl;
  }

  public getChildFrames(): ChildFrame[] {
    return [];
  }

  private runtimeSnapshotId: string | null = null;

  public async executeJavaScript(code: string): Promise<unknown> {
    if (code.includes("__PASEO_BROWSER_AUTOMATION__ || {}).snapshotId")) {
      return this.runtimeSnapshotId;
    }
    if (code.includes("__PASEO_ARIA_SNAPSHOT__")) {
      this.runtimeSnapshotId = code.match(/const SNAPSHOT_ID = "([^"]+)"/)?.[1] ?? null;
      return JSON.stringify({
        marker: "__PASEO_ARIA_SNAPSHOT__",
        root: {
          kind: "role",
          role: "document",
          name: "Fixture",
          tagName: "document",
          attributes: [],
          children: this.snapshotNodes,
        },
        refs: ["@e1"],
        truncated: this.alreadyTruncated,
        stats: { nodeCount: 4, refCount: 1, textLength: 0, iframeCount: 0, maxDepth: 1 },
      });
    }
    return this.actionResult;
  }
}

interface FakeDomNode {
  role?: string;
  name?: string;
  text?: string;
  actionable?: boolean;
  // On an <iframe>: the id of the child frame it hosts.
  frame?: number;
  children?: FakeDomNode[];
}

/**
 * A frame document that answers the host's scripts the way the injected snapshot script does:
 * pre-order node counting against MAX_NODES, refs numbered from REF_START up to MAX_REFS, and
 * <iframe> nodes carrying the id of their frame once the owner record has it (`owners`).
 */
class FakeFrameDocument {
  public readonly scripts: string[] = [];
  public readonly owners = new Set<number>();
  public failure: Error | null = null;
  public actionResult: unknown = { ok: true };

  public constructor(
    public readonly title: string,
    public nodes: FakeDomNode[],
  ) {}

  // The snapshot id the document's ref runtime carries: the last walk's, until it navigates.
  public runtimeSnapshotId: string | null = null;

  public async executeJavaScript(code: string): Promise<unknown> {
    this.scripts.push(code);
    if (this.failure) {
      throw this.failure;
    }
    if (code.includes("__PASEO_ARIA_SNAPSHOT__")) {
      this.runtimeSnapshotId = code.match(/const SNAPSHOT_ID = "([^"]+)"/)?.[1] ?? null;
      return JSON.stringify(this.snapshot(code));
    }
    if (code.includes("__PASEO_BROWSER_AUTOMATION__ || {}).snapshotId")) {
      return this.runtimeSnapshotId;
    }
    return this.actionResult;
  }

  public snapshotScripts(): string[] {
    return this.scripts.filter((script) => script.includes("__PASEO_ARIA_SNAPSHOT__"));
  }

  public hostsFrame(frameId: number): boolean {
    const visit = (nodes: FakeDomNode[]): boolean =>
      nodes.some((node) => node.frame === frameId || visit(node.children ?? []));
    return visit(this.nodes);
  }

  private snapshot(code: string) {
    const maxNodes = readScriptConstant(code, "MAX_NODES");
    const maxRefs = readScriptConstant(code, "MAX_REFS");
    const refStart = readScriptConstant(code, "REF_START");
    const refs: string[] = [];
    let nodeCount = 0;
    let iframeCount = 0;
    let truncated = false;
    const visit = (node: FakeDomNode): Record<string, unknown> | null => {
      if (nodeCount >= maxNodes) {
        truncated = true;
        return null;
      }
      nodeCount += 1;
      if (node.text !== undefined) {
        return { kind: "text", text: node.text };
      }
      const children = (node.children ?? []).flatMap((child) => {
        const visited = visit(child);
        return visited ? [visited] : [];
      });
      let ref: string | undefined;
      if (node.actionable && refs.length < maxRefs) {
        ref = `@e${refStart + refs.length + 1}`;
        refs.push(ref);
      } else if (node.actionable) {
        truncated = true;
      }
      if (node.frame !== undefined) {
        iframeCount += 1;
      }
      const bound = node.frame !== undefined && this.owners.has(node.frame);
      return {
        kind: "role",
        role: node.role,
        name: node.name ?? "",
        tagName: node.role ?? "div",
        attributes: [],
        children,
        ...(ref ? { ref } : {}),
        ...(bound ? { frameId: node.frame } : {}),
      };
    };
    const children = this.nodes.flatMap((node) => {
      const visited = visit(node);
      return visited ? [visited] : [];
    });
    return {
      marker: "__PASEO_ARIA_SNAPSHOT__",
      root: {
        kind: "role",
        role: "document",
        name: this.title,
        tagName: "document",
        attributes: [],
        children,
      },
      refs,
      truncated,
      stats: { nodeCount, refCount: refs.length, textLength: 0, iframeCount, maxDepth: 2 },
    };
  }
}

class FakeChildFrame extends FakeFrameDocument implements ChildFrame {
  public readonly isOutOfProcess = false;

  public constructor(
    public readonly id: number,
    public readonly parentId: number | null,
    title: string,
    nodes: FakeDomNode[],
  ) {
    super(title, nodes);
  }
}

/**
 * The tab's main document. Binding records each child frame in the document whose <iframe> hosts
 * it, the way DOM.getFrameOwner pairs them in the browser.
 */
class FakeFramedPage extends FakeFrameDocument implements SnapshotPage {
  public childFrames: FakeChildFrame[] = [];
  public bindings = 0;
  public afterBinding: (() => void) | null = null;

  public getURL(): string {
    return "https://shop.test/checkout";
  }

  public getChildFrames(): ChildFrame[] {
    return this.childFrames;
  }

  public async bindFrameOwners(): Promise<void> {
    this.bindings += 1;
    for (const child of this.childFrames) {
      const parent =
        child.parentId === null
          ? this
          : this.childFrames.find((frame) => frame.id === child.parentId);
      if (parent?.hostsFrame(child.id)) {
        parent.owners.add(child.id);
      }
    }
    this.afterBinding?.();
  }
}

function readScriptConstant(code: string, name: string): number {
  const match = code.match(new RegExp(`const ${name} = (\\d+);`));
  if (!match) {
    throw new Error(`Snapshot script has no ${name}`);
  }
  return Number(match[1]);
}

function button(name: string): FakeDomNode {
  return { role: "button", name, actionable: true };
}

function textbox(name: string): FakeDomNode {
  return { role: "textbox", name, actionable: true };
}

function iframe(frame: number, name = ""): FakeDomNode {
  return { role: "iframe", name, frame };
}

function requireRefTarget(result: BrowserRefTargetResult) {
  if (!result.ok) {
    throw new Error(`Expected a ref target, got ${result.reason}`);
  }
  return result.target;
}

describe("BrowserSnapshotEngine", () => {
  it("renders a hierarchical ARIA YAML snapshot with static text and actionable refs", async () => {
    const page = new SnapshotFixture();
    const engine = new BrowserSnapshotEngine();

    await expect(engine.snapshot({ browserId: "browser-1", page })).resolves.toEqual({
      format: "aria-yaml",
      snapshot: [
        '- document "Fixture"',
        '  - heading "Settings" [level=1]',
        '  - text: "Connected as Maya"',
        '  - button "Save changes" [ref=@e1]',
      ].join("\n"),
      truncated: false,
      stats: { nodeCount: 4, refCount: 1, textLength: 119, iframeCount: 0, maxDepth: 1 },
    });
  });

  it("resolves a ref against the ref table of the snapshot that took it", async () => {
    const page = new SnapshotFixture();
    const engine = new BrowserSnapshotEngine();
    await engine.snapshot({ browserId: "browser-1", page });
    const first = requireRefTarget(
      engine.resolveRefTarget({ browserId: "browser-1", page, ref: "@e1" }),
    );
    await engine.snapshot({ browserId: "browser-1", page });

    page.currentUrl = "https://example.com/form?panel=advanced";

    const target = requireRefTarget(
      engine.resolveRefTarget({ browserId: "browser-1", page, ref: "@e1" }),
    );
    expect(target.frames).toEqual([page]);
    const snapshotId = target.elementExpression.match(/resolve\("@e1", "([^"]+)"\)/)?.[1];
    expect(snapshotId).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.elementExpression).not.toContain(snapshotId);
    // The fingerprint stays in the page; only the ref and snapshot cross over.
    expect(target.elementExpression).not.toContain("Save changes");
  });

  it("treats missing host-side ref metadata as a stale ref", async () => {
    const page = new SnapshotFixture();
    const engine = new BrowserSnapshotEngine();
    await engine.snapshot({ browserId: "browser-1", page });

    expect(engine.resolveRefTarget({ browserId: "browser-1", page, ref: "@e2" })).toEqual({
      ok: false,
      reason: "missing_ref",
    });
  });

  it("marks rendered output truncation explicitly and deterministically", async () => {
    const page = new SnapshotFixture();
    page.snapshotNodes = [
      {
        kind: "text",
        text: "A".repeat(81_000),
      },
    ];
    const engine = new BrowserSnapshotEngine();

    const snapshot = await engine.snapshot({ browserId: "browser-1", page });

    expect(snapshot.truncated).toBe(true);
    expect(snapshot.snapshot.endsWith('- text: "Snapshot truncated."')).toBe(true);
    expect(snapshot.stats.textLength).toBeLessThanOrEqual(80_000);
  });

  it("leaves room in the rendered cap for text returned beside the snapshot", async () => {
    const page = new SnapshotFixture();
    page.snapshotNodes = [{ kind: "text", text: "A".repeat(81_000) }];
    const engine = new BrowserSnapshotEngine();

    const snapshot = await engine.snapshot({
      browserId: "browser-1",
      page,
      reservedTextLength: 1_000,
    });

    expect(snapshot.truncated).toBe(true);
    expect(snapshot.stats.textLength).toBeLessThanOrEqual(79_000);
  });

  it("keeps the last rendered node when a short snapshot was capped by node count", async () => {
    const page = new SnapshotFixture();
    page.alreadyTruncated = true;
    page.snapshotNodes = [
      {
        kind: "role",
        role: "button",
        name: "Final action",
        tagName: "button",
        attributes: [],
        ref: "@e1",
        children: [],
      },
    ];
    const engine = new BrowserSnapshotEngine();

    const snapshot = await engine.snapshot({ browserId: "browser-1", page });

    expect(snapshot.truncated).toBe(true);
    expect(snapshot.snapshot).toBe(
      [
        '- document "Fixture"',
        '  - button "Final action" [ref=@e1]',
        '- text: "Snapshot truncated."',
      ].join("\n"),
    );
  });
});

describe("BrowserSnapshotEngine child frames", () => {
  it("nests each frame's tree under its iframe and numbers refs across frames", async () => {
    const page = new FakeFramedPage("Checkout", [
      button("Edit cart"),
      iframe(7, "Payment"),
      button("Place order"),
    ]);
    page.childFrames = [
      new FakeChildFrame(7, null, "Pay", [textbox("Card number"), button("Pay now")]),
    ];
    const engine = new BrowserSnapshotEngine();

    const snapshot = await engine.snapshot({ browserId: "browser-1", page });

    expect(snapshot.snapshot).toBe(
      [
        '- document "Checkout"',
        '  - button "Edit cart" [ref=@e1]',
        '  - iframe "Payment"',
        '    - textbox "Card number" [ref=@e3]',
        '    - button "Pay now" [ref=@e4]',
        '  - button "Place order" [ref=@e2]',
      ].join("\n"),
    );
    expect(snapshot.stats).toEqual({
      nodeCount: 5,
      refCount: 4,
      textLength: snapshot.snapshot.length,
      iframeCount: 1,
      maxDepth: 3,
    });
    expect(snapshot.truncated).toBe(false);
  });

  it("takes one snapshot of a browser at a time, so a snapshot's refs outlive an overlapping one", async () => {
    const page = new FakeFramedPage("Checkout", [iframe(7, "Payment")]);
    const payment = new FakeChildFrame(7, null, "Pay", [button("Pay now")]);
    page.childFrames = [payment];
    const engine = new BrowserSnapshotEngine();
    // The first snapshot stops inside the frame until released.
    let release = () => {};
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const walk = payment.executeJavaScript.bind(payment);
    payment.executeJavaScript = async (code) => {
      if (code.includes("__PASEO_ARIA_SNAPSHOT__") && payment.snapshotScripts().length === 0) {
        await paused;
      }
      return walk(code);
    };

    const first = engine.snapshot({ browserId: "browser-1", page });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = engine.snapshot({ browserId: "browser-1", page });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const pageWalksWhilePaused = page.snapshotScripts().length;
    release();
    await Promise.all([first, second]);

    expect(pageWalksWhilePaused).toBe(1);
    expect(page.snapshotScripts()).toHaveLength(2);
    expect(payment.snapshotScripts()).toHaveLength(2);
  });

  it("walks again when the tab navigates mid-snapshot instead of publishing the old document's refs", async () => {
    const page = new FakeFramedPage("Checkout", [iframe(7, "Payment")]);
    const payment = new FakeChildFrame(7, null, "Pay", [button("Pay now")]);
    page.childFrames = [payment];
    const engine = new BrowserSnapshotEngine();
    let release = () => {};
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const walk = payment.executeJavaScript.bind(payment);
    payment.executeJavaScript = async (code) => {
      if (code.includes("__PASEO_ARIA_SNAPSHOT__") && payment.snapshotScripts().length === 0) {
        await paused;
      }
      return walk(code);
    };

    const before = engine.snapshot({ browserId: "browser-1", page });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The tab navigates: the service clears the browser and a new snapshot follows.
    engine.clearBrowser("browser-1");
    page.nodes = [button("Continue")];
    page.childFrames = [];
    const after = engine.snapshot({ browserId: "browser-1", page });
    release();
    const [first, second] = await Promise.all([before, after]);

    expect(first.snapshot).toBe('- document "Checkout"\n  - button "Continue" [ref=@e1]');
    expect(second.snapshot).toBe(first.snapshot);
    expect(engine.resolveRefTarget({ browserId: "browser-1", page, ref: "@e1" })).toMatchObject({
      ok: true,
      target: { chain: [] },
    });
  });

  it("walks again when the page navigates on its own while its frames are walked", async () => {
    const page = new FakeFramedPage("Checkout", [button("Old pay"), iframe(7, "Payment")]);
    const payment = new FakeChildFrame(7, null, "Pay", [button("Pay now")]);
    page.childFrames = [payment];
    const walk = payment.executeJavaScript.bind(payment);
    payment.executeJavaScript = async (code) => {
      if (code.includes("__PASEO_ARIA_SNAPSHOT__")) {
        // The page navigates mid-walk, outside any command: a new document, no ref runtime.
        page.nodes = [button("Continue")];
        page.childFrames = [];
        page.runtimeSnapshotId = null;
      }
      return walk(code);
    };
    const engine = new BrowserSnapshotEngine();

    const snapshot = await engine.snapshot({ browserId: "browser-1", page });

    expect(snapshot.snapshot).toBe('- document "Checkout"\n  - button "Continue" [ref=@e1]');
    expect(page.snapshotScripts()).toHaveLength(2);
  });

  it("fails without publishing refs when the page navigates during every walk", async () => {
    const page = new FakeFramedPage("Checkout", [button("Old pay"), iframe(7, "Payment")]);
    const payment = new FakeChildFrame(7, null, "Pay", [button("Pay now")]);
    page.childFrames = [payment];
    const walk = payment.executeJavaScript.bind(payment);
    payment.executeJavaScript = async (code) => {
      if (code.includes("__PASEO_ARIA_SNAPSHOT__")) {
        page.runtimeSnapshotId = null;
      }
      return walk(code);
    };
    const engine = new BrowserSnapshotEngine();

    await expect(engine.snapshot({ browserId: "browser-1", page })).rejects.toBeInstanceOf(
      SnapshotNavigatedError,
    );
    expect(page.snapshotScripts()).toHaveLength(3);
    expect(engine.resolveRefTarget({ browserId: "browser-1", page, ref: "@e1" })).toMatchObject({
      ok: false,
    });
  });

  it("pairs frames with iframes by the owner the browser names, not by frame order or name", async () => {
    const page = new FakeFramedPage("Portal", [iframe(20, "Blade"), iframe(21)]);
    page.childFrames = [
      new FakeChildFrame(21, null, "POST result", [button("Review offer")]),
      new FakeChildFrame(20, null, "Blade", [button("Open settings")]),
    ];
    const engine = new BrowserSnapshotEngine();

    const snapshot = await engine.snapshot({ browserId: "browser-1", page });

    expect(page.bindings).toBe(1);
    expect(snapshot.snapshot).toBe(
      [
        '- document "Portal"',
        '  - iframe "Blade"',
        '    - button "Open settings" [ref=@e1]',
        "  - iframe",
        '    - button "Review offer" [ref=@e2]',
      ].join("\n"),
    );
  });

  it("keeps each frame under its own iframe when a sibling iframe is removed mid-snapshot", async () => {
    const page = new FakeFramedPage("Portal", [iframe(20, "Alpha"), iframe(21, "Beta")]);
    const alpha = new FakeChildFrame(20, null, "Alpha", [button("Alpha action")]);
    const beta = new FakeChildFrame(21, null, "Beta", [button("Beta action")]);
    page.childFrames = [alpha, beta];
    // Alpha's <iframe> goes away after owners are bound; its frame is still being torn down.
    page.afterBinding = () => {
      page.nodes = [iframe(21, "Beta")];
    };
    const engine = new BrowserSnapshotEngine();

    const snapshot = await engine.snapshot({ browserId: "browser-1", page });

    expect(snapshot.snapshot).toBe(
      ['- document "Portal"', '  - iframe "Beta"', '    - button "Beta action" [ref=@e1]'].join(
        "\n",
      ),
    );
    expect(alpha.snapshotScripts()).toEqual([]);
    const target = requireRefTarget(
      engine.resolveRefTarget({ browserId: "browser-1", page, ref: "@e1" }),
    );
    expect(target.frames).toEqual([beta, page]);
  });

  it("leaves an iframe empty when its owner could not be bound", async () => {
    const page = new FakeFramedPage("Portal", [iframe(20, "Late")]);
    const late = new FakeChildFrame(20, null, "Late", [button("Unbound")]);
    page.childFrames = [late];
    page.bindFrameOwners = async () => undefined;
    const engine = new BrowserSnapshotEngine();

    const snapshot = await engine.snapshot({ browserId: "browser-1", page });

    expect(snapshot.snapshot).toBe(['- document "Portal"', '  - iframe "Late"'].join("\n"));
    expect(late.snapshotScripts()).toEqual([]);
  });

  it("descends into nested frames and records the frame chain that owns each ref", async () => {
    const page = new FakeFramedPage("Top", [iframe(30, "Outer")]);
    const outer = new FakeChildFrame(30, null, "Outer", [iframe(31, "Inner")]);
    const inner = new FakeChildFrame(31, 30, "Inner", [button("Deep action")]);
    page.childFrames = [inner, outer];
    const engine = new BrowserSnapshotEngine();

    const snapshot = await engine.snapshot({ browserId: "browser-1", page });

    expect(snapshot.snapshot).toBe(
      [
        '- document "Top"',
        '  - iframe "Outer"',
        '    - iframe "Inner"',
        '      - button "Deep action" [ref=@e1]',
      ].join("\n"),
    );
    expect(snapshot.stats.iframeCount).toBe(2);
    const target = requireRefTarget(
      engine.resolveRefTarget({ browserId: "browser-1", page, ref: "@e1" }),
    );
    expect(target.frames).toEqual([inner, outer, page]);
  });

  it("leaves out frames whose iframe the snapshot hides and never scripts them", async () => {
    const page = new FakeFramedPage("Page", [button("Visible")]);
    const hidden = new FakeChildFrame(40, null, "Hidden", [button("Secret")]);
    page.childFrames = [hidden];
    const engine = new BrowserSnapshotEngine();

    const snapshot = await engine.snapshot({ browserId: "browser-1", page });

    expect(snapshot.snapshot).toBe(
      ['- document "Page"', '  - button "Visible" [ref=@e1]'].join("\n"),
    );
    expect(hidden.scripts).toEqual([]);
  });

  it("keeps the rest of the snapshot when a frame is destroyed or answers garbage", async () => {
    const page = new FakeFramedPage("Page", [
      iframe(50, "Gone"),
      iframe(51, "Blank"),
      iframe(52, "Live"),
    ]);
    const destroyed = new FakeChildFrame(50, null, "Gone", [button("Lost")]);
    const blank = new FakeChildFrame(51, null, "Blank", []);
    const live = new FakeChildFrame(52, null, "Live", [button("Still here")]);
    page.childFrames = [destroyed, blank, live];
    const engine = new BrowserSnapshotEngine();
    await engine.snapshot({ browserId: "browser-1", page });
    destroyed.failure = new Error(
      "Render frame was disposed before WebFrameMain could be accessed",
    );
    blank.executeJavaScript = async () => "not a snapshot";

    const snapshot = await engine.snapshot({ browserId: "browser-1", page });

    expect(snapshot.snapshot).toBe(
      [
        '- document "Page"',
        '  - iframe "Gone"',
        '  - iframe "Blank"',
        '  - iframe "Live"',
        '    - button "Still here" [ref=@e1]',
      ].join("\n"),
    );
    expect(engine.resolveRefTarget({ browserId: "browser-1", page, ref: "@e2" })).toEqual({
      ok: false,
      reason: "missing_ref",
    });
  });

  it("gives each frame only the node and ref budget the frames before it left", async () => {
    const mainButtons = Array.from({ length: 498 }, (_, index) => button(`Main ${index}`));
    const page = new FakeFramedPage("Busy", [...mainButtons, iframe(60, "Widget")]);
    const widget = new FakeChildFrame(60, null, "Widget", [
      button("Widget A"),
      button("Widget B"),
      button("Widget C"),
    ]);
    page.childFrames = [widget];
    const engine = new BrowserSnapshotEngine();

    const snapshot = await engine.snapshot({ browserId: "browser-1", page });

    expect(widget.snapshotScripts()).toHaveLength(1);
    expect(widget.snapshotScripts()[0]).toContain("const MAX_NODES = 1001;");
    expect(widget.snapshotScripts()[0]).toContain("const MAX_REFS = 2;");
    expect(widget.snapshotScripts()[0]).toContain("const REF_START = 498;");
    expect(snapshot.stats.refCount).toBe(500);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.snapshot).toContain('    - button "Widget B" [ref=@e500]');
    expect(snapshot.snapshot).toContain('    - button "Widget C"\n');
    expect(snapshot.snapshot.endsWith('- text: "Snapshot truncated."')).toBe(true);
  });

  it("stops descending once the node budget is spent", async () => {
    const filler = Array.from({ length: 1_499 }, (_, index) => ({ text: `Line ${index}` }));
    const page = new FakeFramedPage("Long", [...filler, iframe(70, "Late")]);
    const late = new FakeChildFrame(70, null, "Late", [button("Unreached")]);
    page.childFrames = [late];
    const engine = new BrowserSnapshotEngine();

    const snapshot = await engine.snapshot({ browserId: "browser-1", page });

    expect(late.snapshotScripts()).toEqual([]);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.stats.nodeCount).toBe(1_500);
  });

  it("fills a frame's ref inside the frame that owns it", async () => {
    const page = new FakeFramedPage("Checkout", [iframe(80, "Payment")]);
    const payment = new FakeChildFrame(80, null, "Pay", [textbox("Card number")]);
    page.childFrames = [payment];
    const engine = new BrowserSnapshotEngine();
    await engine.snapshot({ browserId: "browser-1", page });

    await expect(
      engine.fill({ browserId: "browser-1", page, ref: "@e1", value: "4242" }),
    ).resolves.toEqual({ ok: true });

    expect(payment.scripts.at(-1)).toContain('"4242"');
    expect(payment.scripts.at(-1)).toContain('resolve("@e1"');
    expect(page.scripts.some((script) => script.includes('"4242"'))).toBe(false);
  });

  it("reports a fill as stale when the owning frame is destroyed mid-call", async () => {
    const page = new FakeFramedPage("Checkout", [iframe(80, "Payment")]);
    const payment = new FakeChildFrame(80, null, "Pay", [textbox("Card number")]);
    page.childFrames = [payment];
    const engine = new BrowserSnapshotEngine();
    await engine.snapshot({ browserId: "browser-1", page });
    payment.failure = new FrameGoneError();

    await expect(
      engine.fill({ browserId: "browser-1", page, ref: "@e1", value: "4242" }),
    ).resolves.toEqual({ ok: false, reason: "stale_ref" });
  });

  it("treats a frame's refs as stale once the frame or an ancestor frame is gone", async () => {
    const page = new FakeFramedPage("Top", [iframe(90, "Outer")]);
    const outer = new FakeChildFrame(90, null, "Outer", [iframe(91, "Inner")]);
    const inner = new FakeChildFrame(91, 90, "Inner", [button("Deep action")]);
    page.childFrames = [outer, inner];
    const engine = new BrowserSnapshotEngine();
    await engine.snapshot({ browserId: "browser-1", page });

    page.childFrames = [inner];
    expect(engine.resolveRefTarget({ browserId: "browser-1", page, ref: "@e1" })).toEqual({
      ok: false,
      reason: "stale_ref",
    });
    await expect(
      engine.select({ browserId: "browser-1", page, ref: "@e1", value: "x" }),
    ).resolves.toEqual({ ok: false, reason: "stale_ref" });

    page.childFrames = [];
    expect(engine.resolveRefTarget({ browserId: "browser-1", page, ref: "@e1" })).toEqual({
      ok: false,
      reason: "stale_ref",
    });
    expect(inner.scripts.filter((script) => script.includes('"x"'))).toEqual([]);
  });
});
