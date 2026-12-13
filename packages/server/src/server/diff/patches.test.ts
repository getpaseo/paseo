import { describe, expect, it } from "vitest";
import { splitGitPatchSections } from "./patches.js";

describe("splitGitPatchSections", () => {
  it("splits multi-file patches including binary, renamed, and prefixed diff --git hunk lines", () => {
    const textSection = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,3 @@",
      " diff --git a/fake.ts b/fake.ts",
      "-const a = 1;",
      "+const a = 2;",
      "+diff --git a/fake2.ts b/fake2.ts",
      "\\ No newline at end of file",
      "",
    ].join("\n");

    const binarySection = [
      "diff --git a/assets/icon.png b/assets/icon.png",
      "new file mode 100644",
      "index 0000000..3333333",
      "Binary files /dev/null and b/assets/icon.png differ",
      "",
    ].join("\n");

    const renameSection = [
      "diff --git a/src/old.ts b/src/new.ts",
      "similarity index 100%",
      "rename from src/old.ts",
      "rename to src/new.ts",
      "",
    ].join("\n");

    const patches = splitGitPatchSections(textSection + binarySection + renameSection, 10_000);

    expect(Array.from(patches.keys())).toEqual(["src/a.ts", "assets/icon.png", "src/new.ts"]);
    expect(patches.get("src/a.ts")).toEqual({ stdout: textSection, truncated: false });
    expect(patches.get("assets/icon.png")).toEqual({ stdout: binarySection, truncated: false });
    expect(patches.get("src/new.ts")).toEqual({ stdout: renameSection, truncated: false });
  });

  it("enforces exact UTF-8 byte limits across ASCII and multi-byte patches", () => {
    const patch = [
      "diff --git a/unicode.txt b/unicode.txt",
      "--- a/unicode.txt",
      "+++ b/unicode.txt",
      "@@ -1 +1 @@",
      "-旧文本",
      "+新文本🚀",
      "",
    ].join("\n");
    const exactBytes = Buffer.byteLength(patch);

    expect(splitGitPatchSections(patch, exactBytes).get("unicode.txt")?.truncated).toBe(false);
    expect(splitGitPatchSections(patch, exactBytes - 1).get("unicode.txt")?.truncated).toBe(true);
  });

  it("concatenates repeated sections for the same path and checks combined byte length", () => {
    const first = [
      "diff --git a/link.txt b/link.txt",
      "deleted file mode 120000",
      "--- a/link.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-target",
      "",
    ].join("\n");
    const second = [
      "diff --git a/link.txt b/link.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/link.txt",
      "@@ -0,0 +1 @@",
      "+regular file",
      "",
    ].join("\n");
    const combined = first + second;
    const combinedBytes = Buffer.byteLength(combined);

    const underLimit = splitGitPatchSections(combined, combinedBytes);
    expect(underLimit.get("link.txt")).toEqual({ stdout: combined, truncated: false });

    const overLimit = splitGitPatchSections(combined, combinedBytes - 1);
    expect(overLimit.get("link.txt")).toEqual({ stdout: combined, truncated: true });
  });

  it("returns an empty map for empty stdout and throws on blank invalid headers", () => {
    expect(splitGitPatchSections("", 1024).size).toBe(0);
    expect(() => splitGitPatchSections("\ndiff --git a/a.ts b/a.ts\n", 1024)).toThrow(
      "Git returned an invalid patch header",
    );
  });
});
