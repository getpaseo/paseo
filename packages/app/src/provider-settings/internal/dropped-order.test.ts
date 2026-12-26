import { expect, it } from "vitest";
import { arrangeAsDropped } from "./dropped-order";

const rows = [{ id: "claude" }, { id: "codex" }, { id: "added-since" }];

it("arranges rows on an engine without Array.prototype.toSorted", () => {
  const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, "toSorted");
  Reflect.deleteProperty(Array.prototype, "toSorted");

  try {
    expect(arrangeAsDropped(rows, ["codex", "claude"])).toEqual([
      { id: "codex" },
      { id: "claude" },
      { id: "added-since" },
    ]);
    expect(rows.map((row) => row.id)).toEqual(["claude", "codex", "added-since"]);
  } finally {
    if (descriptor) Reflect.defineProperty(Array.prototype, "toSorted", descriptor);
  }
});
