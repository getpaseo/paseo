// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { findMessageMatches, findMessageRows, findRenderedMatches } from "./ranges.web";

// Verbatim baseline implementation for exact equivalence verification.
const BASELINE_BLOCKS = [
  ...["p", "pre", "li", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6"].flatMap((tag) => [
    tag,
    `[data-paseo-markdown-tag="${tag}"]`,
  ]),
  '[role="math"][data-display="block"]',
].join(",");
const BASELINE_IGNORED =
  '[data-paseo-markdown-ignore="true"], [aria-hidden="true"], .katex-mathml, annotation, annotation-xml, button, [role="button"], svg, script, style';

function baselineSearchPattern(query: string): RegExp | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const source = trimmed
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  return new RegExp(source, "giu");
}

function baselineRenderedTextGroups(row: HTMLElement): Text[][] {
  const groups: Text[][] = [];
  const pluginRow = row.dataset.pluginRow === "true";
  const blocks = pluginRow ? `${BASELINE_BLOCKS},div` : BASELINE_BLOCKS;
  const contents = pluginRow
    ? [row]
    : row.querySelectorAll<HTMLElement>('[data-message-text="true"]');
  for (const contentEl of contents) {
    let group: { block: Element; texts: Text[] } | undefined;
    const walker = document.createTreeWalker(
      contentEl,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    );
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (node instanceof Element) {
        if (node.matches(blocks)) group = undefined;
        continue;
      }
      if (!(node instanceof Text) || node.parentElement?.closest(BASELINE_IGNORED)) continue;
      if (
        pluginRow &&
        !node.parentElement?.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      )
        continue;
      const block = node.parentElement?.closest(blocks) ?? contentEl;
      if (group?.block !== block) {
        group = { block, texts: [] };
        groups.push(group.texts);
      }
      group.texts.push(node);
    }
  }
  return groups;
}

function baselineFindRenderedMatches(
  row: HTMLElement,
  query: string,
  compiledPattern?: RegExp,
): Range[] {
  const pattern = compiledPattern ?? baselineSearchPattern(query);
  if (!pattern) return [];
  const ranges: Range[] = [];
  for (const texts of baselineRenderedTextGroups(row)) {
    const points = texts.map((node) => ({ node, start: 0, end: 0 }));
    let text = "";
    for (const point of points) {
      point.start = text.length;
      text += point.node.data;
      point.end = text.length;
    }
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const start = points.find((point) => point.start <= match.index && point.end > match.index);
      const endOffset = match.index + match[0].length;
      const end = points.find((point) => point.start < endOffset && point.end >= endOffset);
      if (!start || !end) continue;
      const range = document.createRange();
      range.setStart(start.node, match.index - start.start);
      range.setEnd(end.node, endOffset - end.start);
      ranges.push(range);
    }
  }
  return ranges;
}

function assertExactRangeEquivalence(actual: Range[], expected: Range[]) {
  expect(actual).toHaveLength(expected.length);
  for (let i = 0; i < expected.length; i++) {
    const a = actual[i]!;
    const e = expected[i]!;
    expect(a.startContainer).toBe(e.startContainer);
    expect(a.startOffset).toBe(e.startOffset);
    expect(a.endContainer).toBe(e.endContainer);
    expect(a.endOffset).toBe(e.endOffset);
  }
}

function content(html: string) {
  const row = document.createElement("div");
  row.innerHTML = `<div data-message-text="true">${html}</div>`;
  document.body.append(row);
  return row;
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("chat-find ranges.web", () => {
  it("resolves single-node matches including repeated and Unicode offsets", () => {
    const row = content("<p>İ😀hello world and HELLO world</p>");
    const actual = findRenderedMatches(row, "hello world");
    const expected = baselineFindRenderedMatches(row, "hello world");

    assertExactRangeEquivalence(actual, expected);
    expect(actual.map((r) => r.toString())).toEqual(["hello world", "HELLO world"]);
    expect(actual[0]!.startOffset).toBe(3);
  });

  it("resolves matches spanning multiple text nodes and nested inline elements", () => {
    const row = content(
      "<p><span>he</span><strong><span>ll</span></strong><em>o </em><span>wo</span><span>rld</span></p>",
    );
    const actual = findRenderedMatches(row, "hello world");
    const expected = baselineFindRenderedMatches(row, "hello world");

    assertExactRangeEquivalence(actual, expected);
    expect(actual.map((r) => r.toString())).toEqual(["hello world"]);
  });

  it("resolves adjacent matches within a node and across exact node boundaries", () => {
    const row = content("<p><span>aaaa</span><span>aa</span><span>a</span><span>a</span></p>");
    const actual = findRenderedMatches(row, "aa");
    const expected = baselineFindRenderedMatches(row, "aa");

    assertExactRangeEquivalence(actual, expected);
    expect(actual.map((r) => r.toString())).toEqual(["aa", "aa", "aa", "aa"]);

    const boundaryRow = content(
      "<p><span>ab</span><span>ab</span><span>a</span><span>b</span></p>",
    );
    const boundaryActual = findRenderedMatches(boundaryRow, "ab");
    const boundaryExpected = baselineFindRenderedMatches(boundaryRow, "ab");

    assertExactRangeEquivalence(boundaryActual, boundaryExpected);
    expect(boundaryActual.map((r) => r.toString())).toEqual(["ab", "ab", "ab"]);
  });

  it("skips empty text nodes identically to baseline and handles zero-length regexes", () => {
    const row = document.createElement("div");
    const textWrap = document.createElement("div");
    textWrap.setAttribute("data-message-text", "true");
    const p = document.createElement("p");
    p.append(
      document.createTextNode(""),
      document.createTextNode("foo"),
      document.createTextNode(""),
      document.createTextNode("bar"),
      document.createTextNode(""),
      document.createTextNode("foobar"),
      document.createTextNode(""),
    );
    textWrap.append(p);
    row.append(textWrap);
    document.body.append(row);

    assertExactRangeEquivalence(
      findRenderedMatches(row, "foobar"),
      baselineFindRenderedMatches(row, "foobar"),
    );

    // Custom compiled zero-length pattern
    const zeroLenActual = findRenderedMatches(row, "ignored", /(?=b)/g);
    const zeroLenExpected = baselineFindRenderedMatches(row, "ignored", /(?=b)/g);
    assertExactRangeEquivalence(zeroLenActual, zeroLenExpected);
  });

  it("skips ignored subtrees and respects ignored ancestors of content", () => {
    const row = content(
      [
        "<p>keep ",
        '<span data-paseo-markdown-ignore="true">skip</span>',
        '<span aria-hidden="true"><span>skip</span></span>',
        '<span class="katex-mathml"><math><annotation>skip</annotation><annotation-xml>skip</annotation-xml></math></span>',
        "<button>skip</button>",
        '<span role="button">skip</span>',
        "<svg><text>skip</text></svg>",
        "<script>skip</script>",
        "<style>skip</style>",
        " keep</p>",
      ].join(""),
    );

    assertExactRangeEquivalence(
      findRenderedMatches(row, "skip"),
      baselineFindRenderedMatches(row, "skip"),
    );
    expect(findRenderedMatches(row, "skip")).toEqual([]);
    assertExactRangeEquivalence(
      findRenderedMatches(row, "keep"),
      baselineFindRenderedMatches(row, "keep"),
    );
    expect(findRenderedMatches(row, "keep")).toHaveLength(2);

    // Ancestor of data-message-text is ignored
    const hiddenRoot = document.createElement("div");
    hiddenRoot.innerHTML =
      '<div aria-hidden="true"><div data-message-text="true"><p>hidden</p></div></div>';
    document.body.append(hiddenRoot);
    expect(findRenderedMatches(hiddenRoot, "hidden")).toEqual([]);
  });

  it("preserves block boundaries within ignored subtrees", () => {
    const row = content('left<span aria-hidden="true"><p>ignored</p></span>right');

    expect(findRenderedMatches(row, "leftright")).toEqual([]);
    expect(findRenderedMatches(row, "ignored")).toEqual([]);
  });

  it("enforces block boundaries including empty nested blocks and block math", () => {
    const row = content(
      [
        "<p>alpha</p><p>beta</p>",
        '<div data-paseo-markdown-tag="h2">head</div><div data-paseo-markdown-tag="li">item</div>',
        "<table><tr><th>col1</th><td>col2</td></tr></table>",
        '<p>before <span role="math" data-display="block">math</span> after</p>',
        '<div data-paseo-markdown-tag="pre"><span>left</span><p></p><span>right</span></div>',
        '<p>outer <p aria-hidden="true">hidden</p> tail</p>',
      ].join(""),
    );

    for (const query of [
      "alphabeta",
      "headitem",
      "col1col2",
      "before math",
      "math after",
      "leftright",
      "outer tail",
      "alpha",
      "tail",
    ]) {
      assertExactRangeEquivalence(
        findRenderedMatches(row, query),
        baselineFindRenderedMatches(row, query),
      );
    }
    expect(findRenderedMatches(row, "alphabeta")).toEqual([]);
    expect(findRenderedMatches(row, "leftright")).toEqual([]);
    expect(findRenderedMatches(row, "outer tail")).toEqual([]);
  });

  it("handles plugin rows with div boundaries and checkVisibility filtering", () => {
    const row = document.createElement("div");
    row.dataset.pluginRow = "true";
    row.innerHTML =
      '<div><div>alpha <span>visible</span></div><div data-hidden="true"><span>hidden</span></div><div>gamma <div></div>delta</div><button>visible</button></div>';
    document.body.append(row);

    const checkVisibility = vi.fn(function (this: Element) {
      return !this.closest('[data-hidden="true"]');
    });
    Object.defineProperty(Element.prototype, "checkVisibility", {
      configurable: true,
      writable: true,
      value: checkVisibility,
    });

    for (const query of ["visible", "hidden", "alpha visible", "gamma delta", "delta"]) {
      assertExactRangeEquivalence(
        findRenderedMatches(row, query),
        baselineFindRenderedMatches(row, query),
      );
    }
    expect(findRenderedMatches(row, "visible")).toHaveLength(1);
    expect(findRenderedMatches(row, "hidden")).toEqual([]);
    expect(findRenderedMatches(row, "gamma delta")).toEqual([]);
  });

  it("resolves findMessageRows and findMessageMatches across rows and handles empty queries", () => {
    const root = document.createElement("div");
    const row1 = document.createElement("div");
    row1.dataset.messageId = 'msg:"1"';
    row1.innerHTML = '<div data-message-text="true"><p>needle one</p></div>';
    const row2 = document.createElement("div");
    row2.dataset.messageId = 'msg:"1"';
    row2.innerHTML = '<div data-message-text="true"><p>needle two</p></div>';
    root.append(row1, row2);
    document.body.append(root);

    // jsdom may not define CSS.escape
    if (typeof globalThis.CSS === "undefined" || typeof globalThis.CSS.escape !== "function") {
      Object.defineProperty(globalThis, "CSS", {
        configurable: true,
        value: {
          escape: (value: string) => value.replace(/["\\]/g, "\\$&"),
        },
      });
    }

    expect(findMessageRows(null, 'msg:"1"')).toEqual([]);
    expect(findMessageRows(root, 'msg:"1"')).toEqual([row1, row2]);
    expect(findMessageMatches(root, 'msg:"1"', "   ")).toEqual([]);
    expect(findMessageMatches(root, 'msg:"1"', "needle").map((r) => r.toString())).toEqual([
      "needle",
      "needle",
    ]);
  });

  it("matches baseline identically on a dense syntax-highlighted code block", () => {
    const row = document.createElement("div");
    const textWrap = document.createElement("div");
    textWrap.setAttribute("data-message-text", "true");
    const pre = document.createElement("pre");

    const tokens = ["const", " ", "value", "_", "idx", " = ", "fn", "(", "value", ");\n"];
    for (let line = 0; line < 60; line++) {
      for (const token of tokens) {
        const span = document.createElement("span");
        span.className = "tok";
        span.textContent = token;
        pre.append(span);
      }
    }
    textWrap.append(pre);
    row.append(textWrap);
    document.body.append(row);

    for (const query of ["value", "value_idx", "const value_idx = fn(value);", "idx = fn"]) {
      const actual = findRenderedMatches(row, query);
      const expected = baselineFindRenderedMatches(row, query);
      assertExactRangeEquivalence(actual, expected);
      expect(actual.length).toBeGreaterThanOrEqual(60);
    }
  });
});
