import { PassThrough } from "node:stream";
import { expect, test } from "vitest";
import { readLines } from "../server/read-lines.js";

test("MSP waits for LF after CR", () => {
  const input = new PassThrough();
  const frames: string[] = [];
  readLines(input, (line) => frames.push(line));
  input.write("message\r");
  expect(frames).toEqual([]);
  input.end("\n");
  expect(frames).toEqual(["message"]);
});

test("MSP preserves a UTF-8 character split across chunks", () => {
  const input = new PassThrough();
  const frames: string[] = [];
  readLines(input, (line) => frames.push(line));
  const bytes = Buffer.from("😀\n");
  input.write(bytes.subarray(0, 2));
  expect(frames).toEqual([]);
  input.end(bytes.subarray(2));
  expect(frames).toEqual(["😀"]);
});
