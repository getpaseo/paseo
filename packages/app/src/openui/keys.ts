/**
 * 列表 key。
 *
 * 本仓库禁止用数组下标当 key（oxlint `react/no-array-index-key`），但 OpenUI 的
 * 节点、表格行、图表序列都是从 lang 里来的匿名值，没有稳定 id。
 * 所以用**内容派生**的 key：内容相同就加序号后缀，既不含下标也不重复。
 */

export interface KeyedItem<T> {
  key: string;
  item: T;
}

export function withKeys<T>(items: readonly T[], keyOf: (item: T) => string): KeyedItem<T>[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = keyOf(item);
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    return { key: occurrence === 1 ? base : `${base}#${occurrence}`, item };
  });
}

/** AST 节点没有 id，用序列化内容派生；序列化失败就退回类型名。 */
export function nodeKey(node: unknown): string {
  if (node === null || node === undefined) {
    return "empty";
  }
  if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
    return `${typeof node}:${String(node)}`;
  }
  try {
    return JSON.stringify(node);
  } catch {
    return typeof node;
  }
}
