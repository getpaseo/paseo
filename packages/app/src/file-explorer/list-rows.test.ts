import { expect, it } from "vitest";
import { buildListRows, findRevealIndex } from "./list-rows";

const entry = {
  kind: "directory",
  name: "src",
  path: "src",
  size: 0,
  modifiedAt: "2026-01-01T00:00:00Z",
} as const;
const child = { ...entry, name: "lib", path: "src/lib" };
const tree = [
  { entry, depth: 0 },
  { entry: child, depth: 1 },
];

it("counts a new file draft when revealing a sibling", () => {
  const rows = buildListRows(tree, { type: "create", parentPath: "src", kind: "file" });
  expect(findRevealIndex(rows, null)).toBe(-1);
  expect(findRevealIndex(rows, "src")).toBe(0);
  expect(findRevealIndex(rows, "src/lib")).toBe(2);
});

it("reveals the inline rename at the original path", () => {
  const rows = buildListRows(tree, { type: "rename", entry: child });
  expect(rows[1]?.type).toBe("rename");
  expect(findRevealIndex(rows, "src/lib")).toBe(1);
});
