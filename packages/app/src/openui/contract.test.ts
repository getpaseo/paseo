/**
 * 组件契约测试。
 *
 * OpenUI 对「不认识的参数」是**静默丢弃**，不报错。所以一旦下面这张表漂了，
 * 表现是界面少了一半内容，而不是报错 —— 只能靠断言守住。
 *
 * 这张表是引擎侧 `packages/extensions-pi/scripts/gen-openui.mjs` 里 COMPONENTS
 * 的镜像（那边生成 SKILL.md 与校验用 schema）。两边必须同名字、同顺序、同枚举。
 * 改这里也要去改那边，并跑 `node scripts/gen-openui.mjs`。
 */

import { describe, expect, it } from "vitest";
import { openUiLibrary } from "./library";

/** [组件名, 位置参数顺序] */
const EXPECTED: [string, string[]][] = [
  ["Stack", ["children", "gap"]],
  ["Row", ["children", "gap", "align"]],
  ["Card", ["title", "children", "subtitle"]],
  ["Heading", ["text", "level"]],
  ["Text", ["text", "tone"]],
  ["Stat", ["label", "value", "delta"]],
  ["Table", ["columns", "rows"]],
  ["Chart", ["kind", "labels", "values"]],
  ["Progress", ["value", "label"]],
  ["Input", ["label", "placeholder", "value"]],
  ["Button", ["text", "intent"]],
  ["Select", ["label", "options", "value"]],
  ["Alert", ["tone", "text"]],
  ["Badge", ["text", "tone"]],
  ["Timeline", ["items"]],
];

interface ShapefulComponent {
  props: { shape: Record<string, unknown> };
}

function components(): Record<string, ShapefulComponent> {
  return (openUiLibrary as unknown as { components: Record<string, ShapefulComponent> }).components;
}

describe("OpenUI 组件契约", () => {
  it("组件集合与顺序和引擎侧一致", () => {
    expect(Object.keys(components())).toEqual(EXPECTED.map(([name]) => name));
  });

  it("每个组件的位置参数顺序和引擎侧一致", () => {
    const actual = Object.entries(components()).map(([name, def]) => [
      name,
      Object.keys(def.props.shape),
    ]);
    expect(actual).toEqual(EXPECTED);
  });
});
