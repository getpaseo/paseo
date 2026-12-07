/**
 * @vitest-environment jsdom
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { OpenUiToolCall } from "./tool-call";

afterEach(cleanup);

const GOOD_LANG = 'root = Alert("success", "部署成功")';
const WITH_TITLE = { lang: GOOD_LANG, title: "生产环境" };
const BAD_LANG = { lang: 'root = Card(title: "命名参数")' };
const BAD_ERROR = "lang 校验失败：\n- [null-required] required field";
const OBJECT_ERROR = { message: "工具崩了" };
const UNKNOWN_INPUT = { notLang: 1 };

describe("OpenUiToolCall", () => {
  it("从工具参数里取到 lang 就渲染界面", () => {
    render(<OpenUiToolCall input={WITH_TITLE} />);

    expect(screen.getByText("生产环境")).toBeDefined();
    expect(screen.getByText("部署成功")).toBeDefined();
  });

  it("工具报错时显示原样错误和 lang 原文，方便回给模型改", () => {
    render(<OpenUiToolCall input={BAD_LANG} error={BAD_ERROR} />);

    expect(screen.getByText("界面没有渲染")).toBeDefined();
    expect(screen.getByText(/null-required/)).toBeDefined();
    expect(screen.getByText(/命名参数/)).toBeDefined();
  });

  it("error 是对象时取它的 message", () => {
    render(<OpenUiToolCall input={BAD_LANG} error={OBJECT_ERROR} />);
    expect(screen.getByText("工具崩了")).toBeDefined();
  });

  it("参数形状不认识时不装作渲染成功", () => {
    render(<OpenUiToolCall input={UNKNOWN_INPUT} />);
    expect(screen.getByText("没有拿到界面内容")).toBeDefined();
  });

  it("input 为空也不抛错", () => {
    render(<OpenUiToolCall input={null} />);
    expect(screen.getByText("没有拿到界面内容")).toBeDefined();
  });
});
