import { type DefaultTreeAdapterMap, parseFragment } from "parse5";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { describe, expect, it } from "vitest";
import { parseAnchorIds, parseCollapsibles, parseHeadings } from "~/docs";
import { docsRehypePlugins, docsRemarkPlugins } from "~/docs-rehype";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

function findElements(root: Node, tagName: string): Element[] {
  const results: Element[] = [];
  function visit(node: Node): void {
    if ("tagName" in node && node.tagName === tagName) results.push(node);
    if ("childNodes" in node) node.childNodes.forEach(visit);
  }
  visit(root);
  return results;
}

function getAttr(element: Element, name: string): string | undefined {
  return element.attrs.find((attr) => attr.name === name)?.value;
}

function textContent(node: Node): string {
  if ("value" in node && node.nodeName === "#text") return node.value;
  if ("childNodes" in node) return node.childNodes.map(textContent).join("");
  return "";
}

function render(markdown: string): string {
  return renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      { remarkPlugins: docsRemarkPlugins, rehypePlugins: docsRehypePlugins("链接到本节") },
      markdown,
    ),
  );
}

const TRANSLATED = [
  "## 安装 {#install}",
  "",
  "### 运行 `paseo run` {#paseo-run}",
  "",
  "## 配置",
  "",
  ":::example[回复 Slack 提及 {#answer-a-slack-mention}]",
  "正文",
  ":::",
  "",
  ":::entry[`paseo schedule` — 管理定时任务 {#paseo-schedule}]",
  "参数说明",
  ":::",
].join("\n");

describe("{#id} anchors", () => {
  it("pin heading ids and leave no literal syntax in the page", () => {
    const html = render(TRANSLATED);
    const fragment = parseFragment(html);

    const h2s = findElements(fragment, "h2");
    expect(h2s.map((el) => getAttr(el, "id"))).toEqual(["install", "配置"]);

    const h3 = findElements(fragment, "h3")[0]!;
    expect(getAttr(h3, "id")).toBe("paseo-run");
    expect(findElements(h3, "code").map(textContent)).toContain("paseo run");

    const details = findElements(fragment, "details");
    const example = details.find((el) => getAttr(el, "id") === "answer-a-slack-mention");
    expect(example).toBeDefined();
    expect(textContent(findElements(example!, "summary")[0]!)).toBe("回复 Slack 提及");

    const entry = details.find((el) => getAttr(el, "id") === "paseo-schedule");
    expect(entry).toBeDefined();
    const entrySummary = findElements(entry!, "summary")[0]!;
    const entryLink = findElements(entrySummary, "a")[0]!;
    expect(getAttr(entryLink, "href")).toBe("#paseo-schedule");
    expect(getAttr(entryLink, "aria-label")).toBe("链接到本节");
    expect(findElements(entrySummary, "code").map(textContent)).toContain("paseo schedule");
    expect(textContent(entrySummary)).toContain("paseo schedule — 管理定时任务");

    expect(html).not.toContain("{#");
  });

  it("give the outline the same ids the page renders", () => {
    expect(parseHeadings(TRANSLATED)).toEqual([
      { depth: 2, text: "安装", id: "install" },
      { depth: 3, text: "运行 paseo run", id: "paseo-run" },
      { depth: 2, text: "配置", id: "配置" },
    ]);
    expect(parseCollapsibles(TRANSLATED)).toEqual([
      { kind: "example", id: "answer-a-slack-mention" },
      { kind: "entry", id: "paseo-schedule" },
    ]);
    expect([...parseAnchorIds(TRANSLATED)]).toEqual([
      "install",
      "paseo-run",
      "配置",
      "answer-a-slack-mention",
      "paseo-schedule",
    ]);
  });

  it("leave English headings to the slugger", () => {
    expect(render("## Install the CLI")).toContain('<h2 id="install-the-cli">');
  });

  it("ignores collapsible directive syntax inside fenced code blocks", () => {
    const markdown = [
      "## Reference",
      "",
      "```markdown",
      ":::entry[Example {#demo}]",
      "Body",
      ":::",
      "",
      ":::example[Sample {#sample-in-code}]",
      "Body",
      ":::",
      "```",
      "",
      ":::entry[`paseo ls` — List agents {#paseo-ls}]",
      "Real entry",
      ":::",
    ].join("\n");

    expect(parseCollapsibles(markdown)).toEqual([{ kind: "entry", id: "paseo-ls" }]);
    expect([...parseAnchorIds(markdown)]).toEqual(["reference", "paseo-ls"]);
  });
});
