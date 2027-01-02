import { it, expect } from "vitest";
import { largePasteFile } from "./clipboard-paste";
it("retains the exact clipboard text for retry at 5000 UTF-16 units", async () => {
  expect(largePasteFile("x".repeat(4999))).toBeNull();
  const text = "🙂".repeat(2499) + "\r\n";
  const file = largePasteFile(text)!;
  expect(file.mimeType).toBe("text/plain");
  expect(await file.readBytes(null)).toEqual(new TextEncoder().encode(text));
  expect(await file.readBytes(null)).toEqual(new TextEncoder().encode(text));
});
