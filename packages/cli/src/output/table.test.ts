import { expect, it } from "vitest";
import { renderTable, visibleLength } from "./table.js";
import type { ListResult, OutputOptions } from "./types.js";

interface Row {
  name: string;
  status: string;
}

const options: OutputOptions = { format: "table", quiet: false, noHeaders: false, noColor: true };

it("measures terminal display width for wide, combining and emoji characters", () => {
  expect(visibleLength("report")).toBe(6);
  expect(visibleLength("开发")).toBe(4);
  expect(visibleLength("é")).toBe(1);
  expect(visibleLength("👍")).toBe(2);
  expect(visibleLength("👨‍👩‍👧")).toBe(2);
});

it("aligns columns by display width for wide, combining and emoji characters", () => {
  const result: ListResult<Row> = {
    type: "list",
    data: [
      { name: "report", status: "idle" },
      { name: "开发", status: "running" },
      { name: "é", status: "idle" },
      { name: "ship 🚀", status: "idle" },
    ],
    schema: {
      idField: "name",
      columns: [
        { header: "NAME", field: "name" },
        { header: "STATUS", field: "status" },
      ],
    },
  };

  expect(renderTable(result, options).split("\n")).toEqual([
    "NAME     STATUS ",
    "report   idle   ",
    "开发     running",
    "e\u0301        idle   ",
    "ship 🚀  idle   ",
  ]);
});
