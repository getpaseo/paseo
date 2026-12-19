import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

const APP_DIR = path.resolve(import.meta.dirname, "../../..");
const read = (file: string) => readFileSync(path.join(APP_DIR, file), "utf8");

describe("GPUI press row", () => {
  test("PressRow keeps pass-through views out of title bars, where GPUI reads them as a drag region", () => {
    const row = read("src/components/ui/press-row.gpui.tsx");
    expect(row).not.toContain("pointerEvents");
    expect(row).not.toContain("passThrough");
  });
});
