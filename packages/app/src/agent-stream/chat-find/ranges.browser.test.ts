import { afterEach, describe, expect, it } from "vitest";
import {
  mountPromptRow,
  pillsIn,
  selectsExactly,
  unmountPromptRows,
} from "./prompt-row.browser-support";
import { findMessageMatches, findRenderedMatches } from "./ranges.web";

afterEach(() => {
  unmountPromptRows();
  document.body.replaceChildren();
});
function content(html: string) {
  const row = document.createElement("div");
  row.innerHTML = `<div data-message-text="true">${html}</div>`;
  document.body.append(row);
  return row;
}
function message(messageId: string, ...blocks: string[]) {
  const root = document.createElement("div");
  for (const block of blocks) {
    const row = document.createElement("div");
    row.dataset.messageId = messageId;
    row.innerHTML = `<div data-message-text="true"><div data-paseo-markdown-tag="p">${block}</div></div>`;
    root.append(row);
  }
  document.body.append(root);
  return root;
}
it("collects a message's occurrences across its block rows in row order", () => {
  const root = message("message-1", "alpha one", "beta", "alpha two");
  const other = document.createElement("div");
  other.dataset.messageId = "message-2";
  other.innerHTML =
    '<div data-message-text="true"><div data-paseo-markdown-tag="p">alpha three</div></div>';
  root.append(other);
  expect(findMessageMatches(root, "message-1", "alpha").map((range) => range.toString())).toEqual([
    "alpha",
    "alpha",
  ]);
  expect(
    findMessageMatches(root, "message-1", "alpha").map(
      (range) => range.startContainer.parentElement?.textContent,
    ),
  ).toEqual(["alpha one", "alpha two"]);
  expect(findMessageMatches(root, "message-2", "alpha")).toHaveLength(1);
  expect(findMessageMatches(null, "message-1", "alpha")).toEqual([]);
});
it("finds each actual occurrence across inline formatting with original Unicode offsets", () => {
  const row = content(
    '<div data-paseo-markdown-tag="p">İ😀hello <strong>world</strong> then <em>hello</em> world</div>',
  );
  const matches = findRenderedMatches(row, "hello world");
  expect(matches.map((range) => range.toString())).toEqual(["hello world", "hello world"]);
  expect(matches[0]!.startOffset).toBe(3);
  expect(matches[0]!.compareBoundaryPoints(Range.START_TO_START, matches[1]!)).toBe(-1);
});
it("ignores controls, keeps block boundaries, and preserves literal code punctuation", () => {
  const row = content(
    '<div data-paseo-markdown-tag="p">first</div><div data-paseo-markdown-tag="p">second</div><div data-paseo-markdown-tag="pre"><span>const a</span><span>.b</span><button>copy a.b</button><span data-paseo-markdown-ignore="true">a.b</span></div>',
  );
  expect(findRenderedMatches(row, "firstsecond")).toEqual([]);
  expect(findRenderedMatches(row, "a.b").map((range) => range.toString())).toEqual(["a.b"]);
});
it("matches whitespace across text nodes without inspecting hidden link destinations", () => {
  const row = content(
    '<div data-paseo-markdown-tag="p"><a href="https://example.com/hidden">hello &amp; world</a>\nline</div>',
  );
  expect(findRenderedMatches(row, "hidden")).toEqual([]);
  expect(findRenderedMatches(row, "world line").map((range) => range.toString())).toEqual([
    "world\nline",
  ]);
});

it("keeps semantic Markdown paragraphs separate while finding inline matches", () => {
  const row = content(
    "<p>İ😀hello <strong>world</strong>; hello <em>world</em>.</p><p>another paragraph</p>",
  );
  expect(findRenderedMatches(row, "hello world").map((range) => range.toString())).toEqual([
    "hello world",
    "hello world",
  ]);
  expect(findRenderedMatches(row, ".another")).toEqual([]);
});

describe("line breaks inside a block", () => {
  const paragraph = (html: string) => content(`<div data-paseo-markdown-tag="p">${html}</div>`);

  it("matches a phrase across a line break with a range spanning both lines", () => {
    const row = paragraph("render<br>pass");
    const [before, , after] = row.querySelector('[data-paseo-markdown-tag="p"]')!.childNodes;

    const matches = findRenderedMatches(row, "render pass");

    expect(matches).toHaveLength(1);
    expect(matches[0]!.startContainer).toBe(before);
    expect(matches[0]!.startOffset).toBe(0);
    expect(matches[0]!.endContainer).toBe(after);
    expect(matches[0]!.endOffset).toBe(4);
  });

  it("does not join the words on either side of a line break", () => {
    expect(findRenderedMatches(paragraph("render<br>pass"), "renderpass")).toEqual([]);
  });

  it("treats consecutive line breaks as whitespace", () => {
    expect(findRenderedMatches(paragraph("render<br><br>pass"), "render pass")).toHaveLength(1);
  });

  it("keeps distinct blocks separate", () => {
    const row = content("<p>render<br></p><br><p><br>pass</p>");

    expect(findRenderedMatches(row, "render pass")).toEqual([]);
  });

  it("ignores a line break inside hidden content", () => {
    const row = paragraph('ren<span aria-hidden="true"><br></span>der');

    expect(findRenderedMatches(row, "render")).toHaveLength(1);
  });

  it("reads through a line break that a plugin row hides", () => {
    const row = pluginRow("<div>ren<br hidden>der</div><div>render<br>pass</div>");

    expect(findRenderedMatches(row, "render")).toHaveLength(2);
    expect(findRenderedMatches(row, "render pass")).toHaveLength(1);
  });
});

function pluginRow(html: string) {
  const row = document.createElement("div");
  row.dataset.pluginRow = "true";
  row.dataset.messageId = "message-1";
  row.innerHTML = html;
  document.body.append(row);
  return row;
}

it("searches a plugin row that sets no text marker, bounding matches by view", () => {
  const row = pluginRow(
    "<div><div>Prompt</div><div>find <span>this</span> needle</div><div>needle</div><button>needle</button></div>",
  );
  expect(findRenderedMatches(row, "needle").map((range) => range.toString())).toEqual([
    "needle",
    "needle",
  ]);
  expect(findRenderedMatches(row, "Promptfind")).toEqual([]);
  expect(findRenderedMatches(row, "find this needle")).toHaveLength(1);
  expect(findMessageMatches(row.parentElement, "message-1", "needle")).toHaveLength(2);
});

it("leaves rows without the plugin marker limited to marked message text", () => {
  const row = document.createElement("div");
  row.innerHTML = "<div>needle</div>";
  document.body.append(row);
  expect(findRenderedMatches(row, "needle")).toEqual([]);
});

it("counts only drawn text in a plugin row, including an opened popover", () => {
  const row = pluginRow(
    '<div><span>visible needle</span><div hidden>hidden needle</div><div style="display:none">display needle</div><span style="visibility:hidden">visibility needle</span><span style="opacity:0">transparent needle</span><div popover="manual">popover needle</div></div>',
  );
  expect(findRenderedMatches(row, "needle").map((range) => range.toString())).toEqual(["needle"]);
  row.querySelector<HTMLElement>("[popover]")!.showPopover();
  expect(findRenderedMatches(row, "needle")).toHaveLength(2);
});

it("keeps text around nested plugin blocks in separate occurrences", () => {
  const row = pluginRow("<div>alpha <div>details</div>beta</div><div>gamma <div></div>delta</div>");
  expect(findRenderedMatches(row, "alpha beta")).toEqual([]);
  expect(findRenderedMatches(row, "gamma delta")).toEqual([]);
  expect(findRenderedMatches(row, "details").map((range) => range.toString())).toEqual(["details"]);
  expect(findRenderedMatches(row, "beta").map((range) => range.toString())).toEqual(["beta"]);
});

it("ignores KaTeX MathML and annotations while keeping block math as a boundary", () => {
  const row = content(
    [
      "<p>Before ",
      '<span role="math" aria-label="alpha" data-display="inline" data-math-source="$alpha$">',
      '<span class="katex">',
      '<span class="katex-mathml"><math><semantics><mrow><mi>alpha</mi></mrow><annotation encoding="application/x-tex">alpha</annotation><annotation-xml encoding="MathML-Content"><ci>alpha</ci></annotation-xml></semantics></math></span>',
      '<span class="katex-html" aria-hidden="true"><span>alpha</span></span>',
      "</span>",
      "</span>",
      " after</p>",
      '<span role="math" aria-label="x^2" data-display="block" data-math-source="$$\nx^2\n$$">block fallback</span>',
      "<p>next</p>",
    ].join(""),
  );

  expect(findRenderedMatches(row, "alpha")).toEqual([]);
  expect(findRenderedMatches(row, "Before").map((range) => range.toString())).toEqual(["Before"]);
  expect(findRenderedMatches(row, "after").map((range) => range.toString())).toEqual(["after"]);
  expect(findRenderedMatches(row, "fallbacknext")).toEqual([]);
  expect(findRenderedMatches(row, "after fallbacknext")).toEqual([]);
});

function promptRow(source: string, parent: HTMLElement = document.body) {
  return mountPromptRow(parent, { messageId: "message-1", rowId: "message-1", source });
}

it.each(["docs/release", "release notes", "DOCS/RELEASE", '@"docs/'])(
  "finds %s in the path a sent file pill abbreviates",
  (query) => {
    const { row } = promptRow('Read @"docs/release notes.md" today');

    const matches = findRenderedMatches(row, query);

    expect(matches).toHaveLength(1);
    expect(selectsExactly(matches[0]!, pillsIn(row)[0]!)).toBe(true);
  },
);

it("orders a sent prompt's matches among the rest of its message", () => {
  const root = message("message-1", "needle before");
  promptRow('@"needle/a.ts" then needle', root);
  const after = root.appendChild(root.firstElementChild!.cloneNode(true) as HTMLElement);
  after.querySelector('[data-message-text="true"]')!.textContent = "needle after";

  const matches = findMessageMatches(root, "message-1", "needle");

  expect(matches.map((range) => range.toString())).toEqual(["needle", "a.ts", "needle", "needle"]);
  expect(selectsExactly(matches[1]!, pillsIn(root)[0]!)).toBe(true);
});

it("maps matches onto the elements a remounted row draws", () => {
  const source = 'open @"docs/a.ts"';
  const first = promptRow(source);
  expect(findRenderedMatches(first.row, "docs")).toHaveLength(1);
  first.unmount();
  const second = promptRow(source);

  const matches = findRenderedMatches(second.row, "docs");

  expect(matches).toHaveLength(1);
  expect(selectsExactly(matches[0]!, pillsIn(second.row)[0]!)).toBe(true);
});

it("counts matches that a collapsed preview clips away", () => {
  const preview = document.body.appendChild(document.createElement("div"));
  Object.assign(preview.style, { maxHeight: "20px", overflow: "hidden" });
  const { row } = promptRow('first line\n\n\n\nlast @"docs/release/a.ts"', preview);

  const matches = findRenderedMatches(row, "docs/release");

  expect(matches).toHaveLength(1);
  expect(matches[0]!.getBoundingClientRect().top).toBeGreaterThan(
    preview.getBoundingClientRect().bottom,
  );
});
