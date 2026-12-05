import { createContext, Script } from "node:vm";
import { describe, expect, test } from "vitest";

import { buildAriaSnapshotScript } from "./aria-snapshot-script.js";
import { FRAME_OWNERS_KEY } from "./frames.js";

/** Just enough DOM for the snapshot script: laid-out, visible elements and text. */
class FakeNode {
  public parentElement: FakeElement | null = null;
  public readonly childNodes: FakeNode[] = [];

  public constructor(public readonly nodeType: number) {}

  public get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join("");
  }
}

class FakeText extends FakeNode {
  public constructor(private readonly text: string) {
    super(3);
  }

  public override get textContent(): string {
    return this.text;
  }
}

class FakeElement extends FakeNode {
  public readonly isConnected = true;
  public readonly isContentEditable = false;
  public readonly contentWindow: object | null;
  public id = "";

  public constructor(
    public readonly tagName: string,
    private readonly attributes: Record<string, string> = {},
    children: FakeNode[] = [],
  ) {
    super(1);
    this.contentWindow = tagName === "IFRAME" ? {} : null;
    for (const child of children) {
      child.parentElement = this;
      this.childNodes.push(child);
    }
  }

  public getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }

  public setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  public hasAttribute(name: string): boolean {
    return name in this.attributes;
  }

  public closest(): null {
    return null;
  }

  public matches(): boolean {
    return false;
  }

  public getBoundingClientRect() {
    return { x: 0, y: 0, width: 100, height: 20, left: 0, top: 0 };
  }
}

function runSnapshot(
  body: FakeElement[],
  budget: { maxTextLength?: number; snapshotId?: string; owners?: Map<number, FakeElement> } = {},
) {
  const window: Record<string, unknown> = {
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };
  const document = {
    title: "Fixture",
    body: { childNodes: body },
    querySelector: () => null,
    getElementById: () => null,
  };
  const context = createContext({
    window,
    document,
    Node: { TEXT_NODE: 3 },
    Element: FakeElement,
    HTMLElement: FakeElement,
  });
  if (budget.owners) {
    // The page's own Map, as the binding writes it.
    const PageMap = new Script("Map").runInContext(context) as MapConstructor;
    window[FRAME_OWNERS_KEY] = new PageMap(budget.owners);
  }
  const script = buildAriaSnapshotScript({
    maxNodes: 1_500,
    maxRefs: 500,
    maxTextLength: budget.maxTextLength ?? 80_000,
    refStart: 0,
    snapshotId: budget.snapshotId ?? "snapshot-1",
  });
  const json = new Script(script).runInContext(context) as string;
  const runtime = window.__PASEO_BROWSER_AUTOMATION__ as {
    resolve(ref: string, snapshotId: string): { ok: boolean; element?: unknown };
  };
  return { json, result: JSON.parse(json), runtime };
}

function labelledButton(label: string): FakeElement {
  return new FakeElement("BUTTON", { "aria-label": label }, [new FakeText("Go")]);
}

describe("ARIA snapshot script", () => {
  test("charges names against the text budget and keeps fingerprints out of the result", () => {
    const buttons = Array.from({ length: 12 }, (_, index) =>
      labelledButton(`${index}`.padEnd(2_048, "x")),
    );

    const { json, result } = runSnapshot(buttons, { maxTextLength: 5_000 });

    expect(result.truncated).toBe(true);
    expect(result.stats.textLength).toBe(5_000);
    expect(json.length).toBeLessThan(5_000 + 1_000);
    expect(result.refs).toEqual(["@e1", "@e2", "@e3"]);
    expect(json).not.toContain("fingerprint");
  });

  test("charges each role against the text budget and sends no tag names", () => {
    // Role attributes the page sets: each is clipped to a token's length and paid for.
    const items = Array.from(
      { length: 300 },
      () => new FakeElement("DIV", { role: "r".repeat(400) }, [new FakeText("")]),
    );

    const { json, result } = runSnapshot(items, { maxTextLength: 1_000 });

    expect(result.truncated).toBe(true);
    expect(result.stats.textLength).toBe(1_000);
    expect(result.root.children[0].role).toBe("r".repeat(32));
    expect(json.length).toBeLessThan(1_000 + 4_000);
    expect(json).not.toContain("tagName");
  });

  test("names the frame of each <iframe> the owner record binds, and no other", () => {
    const bound = new FakeElement("IFRAME", { title: "Payment" });
    const unbound = new FakeElement("IFRAME", { title: "Ad" });

    const { result } = runSnapshot([bound, unbound], { owners: new Map([[7, bound]]) });

    expect(result.root.children).toEqual([
      expect.objectContaining({ role: "iframe", name: "Payment", frameId: 7 }),
      expect.not.objectContaining({ frameId: expect.anything() }),
    ]);
  });

  test("resolves a ref only for the snapshot that took it and while its fingerprint holds", () => {
    const label = "Pay ".padEnd(2_048, "x");
    const pay = labelledButton(label);
    const { runtime } = runSnapshot([pay], { maxTextLength: 100, snapshotId: "snapshot-1" });

    expect(runtime.resolve("@e1", "snapshot-1")).toEqual({ ok: true, element: pay });
    expect(runtime.resolve("@e1", "snapshot-0")).toEqual({ ok: false, reason: "stale_ref" });
    pay.setAttribute("aria-label", `${label}y`);
    expect(runtime.resolve("@e1", "snapshot-1")).toEqual({ ok: false, reason: "stale_ref" });
  });
});
