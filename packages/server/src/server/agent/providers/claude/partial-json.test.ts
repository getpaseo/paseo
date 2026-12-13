import { describe, expect, it } from "vitest";

import { parsePartialJsonObject } from "./partial-json.js";

describe("parsePartialJsonObject", () => {
  it("parses complete objects", () => {
    expect(parsePartialJsonObject('{"command":"pwd","cwd":"/tmp/repo"}')).toEqual({
      value: {
        command: "pwd",
        cwd: "/tmp/repo",
      },
      complete: true,
    });
  });

  it("does not emit incomplete string values", () => {
    expect(parsePartialJsonObject('{"command":"echo ')).toEqual({
      value: {},
      complete: false,
    });
  });

  it("returns only complete prefix fields from incomplete objects", () => {
    expect(parsePartialJsonObject('{"file_path":"src/message.tsx","old_string":"before')).toEqual({
      value: {
        file_path: "src/message.tsx",
      },
      complete: false,
    });
  });

  it("does not emit incomplete nested values", () => {
    expect(parsePartialJsonObject('{"payload":{"path":"src/index.ts","content":"hello')).toEqual({
      value: {},
      complete: false,
    });
  });

  it("returns null for non-object payloads", () => {
    expect(parsePartialJsonObject('"text"')).toBeNull();
    expect(parsePartialJsonObject("[1, 2, 3]")).toBeNull();
    expect(parsePartialJsonObject("123")).toBeNull();
    expect(parsePartialJsonObject("true")).toBeNull();
    expect(parsePartialJsonObject("   ")).toBeNull();
  });

  it("parses strings with and without escape sequences", () => {
    const plain = "a".repeat(2048);
    expect(parsePartialJsonObject(`{"empty":"","plain":"${plain}"}`)).toEqual({
      value: {
        empty: "",
        plain,
      },
      complete: true,
    });

    expect(
      parsePartialJsonObject(
        '{"escapes":"\\"\\\\\\/\\b\\f\\n\\r\\t\\u0041\\u00e9\\u2603\\u00aB","edge":"\\nmiddle\\t"}',
      ),
    ).toEqual({
      value: {
        escapes: '"\\/\b\f\n\r\tA\u00e9\u2603\u00ab',
        edge: "\nmiddle\t",
      },
      complete: true,
    });
  });

  it("handles truncated strings and truncated or invalid escapes", () => {
    expect(parsePartialJsonObject('{"a":"ok","b":"hello\\')).toEqual({
      value: { a: "ok" },
      complete: false,
    });

    expect(parsePartialJsonObject('{"a":"ok","b":"hello\\u')).toEqual({
      value: { a: "ok" },
      complete: false,
    });

    expect(parsePartialJsonObject('{"a":"ok","b":"hello\\u12')).toEqual({
      value: { a: "ok" },
      complete: false,
    });

    expect(parsePartialJsonObject('{"a":"ok","b":"hello\\u123')).toEqual({
      value: { a: "ok" },
      complete: false,
    });

    expect(parsePartialJsonObject('{"a":"ok","b":"hello\\u12g4"}')).toEqual({
      value: { a: "ok" },
      complete: false,
    });

    expect(parsePartialJsonObject('{"a":"ok","b":"hello\\x"}')).toEqual({
      value: { a: "ok" },
      complete: false,
    });

    expect(parsePartialJsonObject('{"a":"ok","incomp')).toEqual({
      value: { a: "ok" },
      complete: false,
    });
  });

  it("parses literals and handles truncated literals", () => {
    expect(parsePartialJsonObject('{"t":true,"f":false,"n":null}')).toEqual({
      value: { t: true, f: false, n: null },
      complete: true,
    });

    for (const truncated of ["t", "tr", "tru", "f", "fa", "fal", "fals", "n", "nu", "nul"]) {
      expect(parsePartialJsonObject(`{"ok":true,"next":${truncated}`)).toEqual({
        value: { ok: true },
        complete: false,
      });
    }
  });

  it("parses numbers and handles truncated numbers", () => {
    expect(
      parsePartialJsonObject(
        '{"zero":0,"negZero":-0,"int":42,"neg":-123,"frac":12.345,"negFrac":-0.5,"exp":1e5,"expPlus":1E+5,"expMinus":1.25e-3}',
      ),
    ).toEqual({
      value: {
        zero: 0,
        negZero: -0,
        int: 42,
        neg: -123,
        frac: 12.345,
        negFrac: -0.5,
        exp: 1e5,
        expPlus: 1e5,
        expMinus: 1.25e-3,
      },
      complete: true,
    });

    expect(parsePartialJsonObject('{"a":1,"b":-')).toEqual({
      value: { a: 1 },
      complete: false,
    });

    expect(parsePartialJsonObject('{"a":1,"b":1e')).toEqual({
      value: { a: 1, b: 1 },
      complete: false,
    });

    expect(parsePartialJsonObject('{"a":1,"b":1.2e+')).toEqual({
      value: { a: 1, b: 1.2 },
      complete: false,
    });

    expect(parsePartialJsonObject('{"a":1,"b":1.')).toEqual({
      value: { a: 1, b: 1 },
      complete: false,
    });

    expect(parsePartialJsonObject('{"a":1,"b":01}')).toEqual({
      value: { a: 1, b: 0 },
      complete: false,
    });
  });

  it("parses nested objects and arrays, both complete and truncated", () => {
    expect(
      parsePartialJsonObject(
        '{"emptyObj":{},"emptyArr":[],"nested":{"arr":[1,"two",true,false,null,{"k":"v"}]}}',
      ),
    ).toEqual({
      value: {
        emptyObj: {},
        emptyArr: [],
        nested: {
          arr: [1, "two", true, false, null, { k: "v" }],
        },
      },
      complete: true,
    });

    expect(parsePartialJsonObject('{"arr":[true,false,null,1.5,"ok"],"tail":"incomplete')).toEqual({
      value: {
        arr: [true, false, null, 1.5, "ok"],
      },
      complete: false,
    });

    expect(parsePartialJsonObject('{"a":1,"arr":[{"x":1},{"y":"incomp')).toEqual({
      value: { a: 1 },
      complete: false,
    });
  });

  it("handles ASCII and Unicode whitespace", () => {
    expect(
      parsePartialJsonObject(
        ' \t\r\n\v\f{\u00a0"a"\u2003:\u30001 ,\ufeff"b"\u2028:\u2029[ true , null ]\u00a0}\u3000\n',
      ),
    ).toEqual({
      value: {
        a: 1,
        b: [true, null],
      },
      complete: true,
    });

    expect(parsePartialJsonObject('{"a":1} trailing')).toEqual({
      value: { a: 1 },
      complete: false,
    });
  });
});
