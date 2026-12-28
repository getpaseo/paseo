import { expect, it } from "vitest";
import { readdir, type FilesystemEntry } from "./search-filesystem.js";

it("shares the same promise only while a directory read is pending", async () => {
  const listing = Promise.withResolvers<FilesystemEntry[]>();
  const read = () => listing.promise;

  const first = readdir("folder", { read });
  const second = readdir("folder", { read });
  listing.resolve([]);
  await Promise.all([first, second]);

  expect(second).toBe(first);
  const next = readdir("folder", { read });
  expect(next).not.toBe(first);
  await next;
});
