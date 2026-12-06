import { expect, it } from "vitest";
import { render, renderError, toCommandError } from "./render.js";

it("preserves the message of an Error with an RPC code in JSON output", () => {
  const error = Object.assign(new Error("Plugin requires Paseo >=0.8.0. Your daemon is 0.7.2."), {
    code: "handler_error",
    requestId: "request-1",
  });
  expect(JSON.parse(renderError(toCommandError(error), { format: "json" }))).toEqual({
    error: {
      code: "handler_error",
      requestId: "request-1",
      message: "Plugin requires Paseo >=0.8.0. Your daemon is 0.7.2.",
    },
  });
});

it("aligns columns by terminal cells for wide and combining characters", () => {
  const output = render(
    {
      type: "list",
      data: [{ name: "开发" }, { name: "e\u0301" }, { name: "ok" }],
      schema: {
        idField: "name",
        columns: [
          { header: "名", field: "name" },
          { header: "ID", field: () => "42" },
        ],
      },
    },
    { format: "table", noColor: true },
  );
  expect(output.split("\n")).toEqual(["名    ID", "开发  42", "e\u0301     42", "ok    42"]);
});

it("aligns columns after Arabic combining marks and newer emoji", () => {
  const output = render(
    {
      type: "list",
      data: [{ name: "مُحَمَّد" }, { name: "🫠" }],
      schema: {
        idField: "name",
        columns: [
          { header: "Name", field: "name" },
          { header: "ID", field: () => "42" },
        ],
      },
    },
    { format: "table", noColor: true },
  );
  expect(output.split("\n")).toEqual(["Name  ID", "مُحَمَّد  42", "🫠    42"]);
});

it("distinguishes text symbols from emoji and measures less common wide characters", () => {
  const output = render(
    {
      type: "list",
      data: [{ name: "©" }, { name: "𖿠" }, { name: "ok" }],
      schema: {
        idField: "name",
        columns: [
          { header: "Name", field: "name" },
          { header: "ID", field: () => "42" },
        ],
      },
    },
    { format: "table", noColor: true },
  );
  expect(output.split("\n")).toEqual(["Name  ID", "©     42", "𖿠    42", "ok    42"]);
});
