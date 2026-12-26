import { once } from "node:events";
import { PassThrough } from "node:stream";
import { expect, test } from "vitest";
import { readLines } from "../server/read-lines.js";

test("MSP waits for LF after CR", async () => {
  const input = new PassThrough();
  const frames: string[] = [];
  readLines(input, (line) => frames.push(line));
  input.write("message\r");
  expect(frames).toEqual([]);
  const ended = once(input, "end");
  input.end("\n");
  await ended;
  expect(frames).toEqual(["message"]);
});

test("MSP preserves a UTF-8 character split across chunks", async () => {
  const input = new PassThrough();
  const frames: string[] = [];
  readLines(input, (line) => frames.push(line));
  const bytes = Buffer.from("😀\n");
  input.write(bytes.subarray(0, 2));
  expect(frames).toEqual([]);
  const ended = once(input, "end");
  input.end(bytes.subarray(2));
  await ended;
  expect(frames).toEqual(["😀"]);
});
