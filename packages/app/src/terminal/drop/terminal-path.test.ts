import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { prepareDroppedPathsForTerminal, prepareTerminalPath } from "./terminal-path";

const POSIX_CASES: ReadonlyArray<
  readonly [input: string, expectedQuoted: string, expectedArg: string]
> = [
  ["/tmp/simple.png", "'/tmp/simple.png'", "/tmp/simple.png"],
  ["/tmp/my image.png", "'/tmp/my image.png'", "/tmp/my image.png"],
  ["/tmp/a$(printf marker).png", "'/tmp/a(printf marker).png'", "/tmp/a(printf marker).png"],
  ["/tmp/`printf marker`.png", "'/tmp/printf marker.png'", "/tmp/printf marker.png"],
  ["/tmp/file (1).png", "'/tmp/file (1).png'", "/tmp/file (1).png"],
  ["/tmp/it's.png", "'/tmp/it'\\''s.png'", "/tmp/it's.png"],
  ["'leading'", "''\\''leading'\\'''", "'leading'"],
  ["/tmp/a''b.png", "'/tmp/a'\\'''\\''b.png'", "/tmp/a''b.png"],
  ["/tmp/a\\b.png", "'/tmp/a\\b.png'", "/tmp/a\\b.png"],
  ["/tmp/a\\'b.png", "'/tmp/a\\'\\''b.png'", "/tmp/a\\'b.png"],
  ['/tmp/it\'s "quoted".png', "'/tmp/it'\\''s \"quoted\".png'", '/tmp/it\'s "quoted".png'],
  ["/tmp/a\nb.png", "'/tmp/a\nb.png'", "/tmp/a\nb.png"],
  ["/tmp/a'\nid\n'b.png", "'/tmp/a'\\''\nid\n'\\''b.png'", "/tmp/a'\nid\n'b.png"],
];

describe("terminal path quoting", () => {
  it("prepares POSIX paths with conservative escaping", () => {
    for (const [input, expectedQuoted] of POSIX_CASES) {
      expect(prepareTerminalPath(input)).toBe(expectedQuoted);
    }
  });

  it.skipIf(process.platform === "win32")(
    "round-trips quoted POSIX paths as single arguments through a real POSIX shell",
    () => {
      for (const [input, , expectedArg] of POSIX_CASES) {
        const quoted = prepareTerminalPath(input);
        const parsed = execFileSync("sh", ["-c", `set -- ${quoted}; printf '%d\\0%s' "$#" "$1"`], {
          encoding: "utf8",
        });
        expect(parsed).toBe(`1\0${expectedArg}`);
      }

      const joined = prepareDroppedPathsForTerminal([
        "/tmp/a.png",
        "/tmp/b c.png",
        "/tmp/it's.png",
      ]);
      const parsedJoined = execFileSync(
        "sh",
        ["-c", `set -- ${joined}; printf '%d' "$#"; printf '\\0%s' "$@"`],
        { encoding: "utf8" },
      );
      expect(parsedJoined).toBe("3\0/tmp/a.png\0/tmp/b c.png\0/tmp/it's.png");
    },
  );

  it("prepares Windows paths with space quoting", () => {
    expect(prepareTerminalPath("C:\\Users\\me\\photo.png")).toBe("C:\\Users\\me\\photo.png");
    expect(prepareTerminalPath("C:\\Users\\O'Connor\\photo.png")).toBe(
      "C:\\Users\\O'Connor\\photo.png",
    );
    expect(prepareTerminalPath("C:\\Users\\me\\photo one.png")).toBe(
      '"C:\\Users\\me\\photo one.png"',
    );
    expect(prepareTerminalPath("C:\\Users\\O'Connor\\photo one.png")).toBe(
      '"C:\\Users\\O\'Connor\\photo one.png"',
    );
    expect(prepareTerminalPath("\\\\server\\share\\photo one.png")).toBe(
      '"\\\\server\\share\\photo one.png"',
    );
  });

  it("joins multiple dropped paths for one terminal input", () => {
    expect(prepareDroppedPathsForTerminal(["/tmp/a.png", "/tmp/b c.png", "/tmp/it's.png"])).toBe(
      "'/tmp/a.png' '/tmp/b c.png' '/tmp/it'\\''s.png'",
    );
  });
});
