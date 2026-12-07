/**
 * @vitest-environment jsdom
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { OpenUiSurface } from "./surface";

afterEach(cleanup);

describe("OpenUiSurface", () => {
  it("渲染一份合法 lang：卡片标题、表格表头与单元格都出现", () => {
    const lang = [
      'root = Card("依赖体积", [tbl])',
      'tbl = Table(["包", "体积"], [["react", "142KB"], ["zod", "58KB"]])',
    ].join("\n");

    render(<OpenUiSurface lang={lang} title="预算" />);

    expect(screen.getByText("预算")).toBeDefined();
    expect(screen.getByText("依赖体积")).toBeDefined();
    expect(screen.getByText("包")).toBeDefined();
    expect(screen.getByText("142KB")).toBeDefined();
    expect(screen.queryByText(/界面没有渲染|下面是原文/)).toBeNull();
  });

  it("堆叠里的多个子节点都渲染，位置参数与引用都没丢", () => {
    const lang = [
      'root = Stack([h, p, b], "l")',
      'h = Heading("发布清单", "1")',
      'p = Text("三个待办", "muted")',
      'b = Badge("阻塞", "error")',
    ].join("\n");

    render(<OpenUiSurface lang={lang} />);

    expect(screen.getByText("发布清单")).toBeDefined();
    expect(screen.getByText("三个待办")).toBeDefined();
    expect(screen.getByText("阻塞")).toBeDefined();
  });

  it("lang 写错时退化成原文，不留白屏", () => {
    const broken = 'root = Card(title: "命名参数会被静默丢弃")';

    render(<OpenUiSurface lang={broken} />);

    expect(screen.getByText(/下面是原文/)).toBeDefined();
    expect(screen.getByText(broken)).toBeDefined();
  });

  it("流式中只写了一半也不进兜底，边生成边渲染", () => {
    // 半截的 lang 自己解析一定报 incomplete，但工具还在跑，这时候该显示部分界面。
    render(<OpenUiSurface lang={'root = Card("发布清单", [h])'} streaming />);

    expect(screen.getByText("发布清单")).toBeDefined();
    expect(screen.queryByText(/下面是原文/)).toBeNull();
  });

  it("空串也走兜底，不抛错", () => {
    render(<OpenUiSurface lang="" />);
    expect(screen.getByText(/下面是原文/)).toBeDefined();
  });
});
