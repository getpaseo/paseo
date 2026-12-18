import { describe, expect, it } from "vitest";
import { inLineEndingsOf } from "./line-endings";

describe("inLineEndingsOf", () => {
  it("writes an unchanged CRLF body back byte for byte", () => {
    const previous = "# Title\r\n\r\nLine one\r\nline two\r\n";
    expect(
      inLineEndingsOf({
        previous,
        text: "# Title\n\nLine one\nline two\n",
        lineSeparator: "\r\n",
      }),
    ).toBe(previous);
  });

  it("ends the edited lines with the file's line separator", () => {
    expect(
      inLineEndingsOf({
        previous: "# Title\r\n\r\nOld text\r\n",
        text: "# Title\n\nNew text\nand more\n",
        lineSeparator: "\r\n",
      }),
    ).toBe("# Title\r\n\r\nNew text\r\nand more\r\n");
  });

  it("keeps mixed line endings outside the edit", () => {
    expect(
      inLineEndingsOf({
        previous: "First\r\n\r\nSecond\n",
        text: "First\n\nChanged\n",
        lineSeparator: "\r\n",
      }),
    ).toBe("First\r\n\r\nChanged\n");
    expect(
      inLineEndingsOf({
        previous: "One\r\rTwo\n\nThree\r\n",
        text: "One\n\nTwo!\n\nThree\n",
        lineSeparator: "\n",
      }),
    ).toBe("One\r\rTwo!\n\nThree\r\n");
  });

  it("keeps a lone CR and a lone LF on either side of the edit as two line breaks", () => {
    expect(inLineEndingsOf({ previous: "Intro\rA", text: "Intro\n\nA", lineSeparator: "\n" })).toBe(
      "Intro\n\nA",
    );
    expect(inLineEndingsOf({ previous: "A\rX\nB", text: "A\n\nB", lineSeparator: "\n" })).toBe(
      "A\n\nB",
    );
    expect(inLineEndingsOf({ previous: "A\rX\nB", text: "A\n\nB", lineSeparator: "\r" })).toBe(
      "A\r\rB",
    );
  });

  it("keeps the file's final line break at its end when a block is appended", () => {
    expect(
      inLineEndingsOf({ previous: "A\r\n\r\nB\n", text: "A\n\nB\n\nC\n", lineSeparator: "\r\n" }),
    ).toBe("A\r\n\r\nB\r\n\r\nC\n");
  });

  it("keeps the file's final line break at its end when the last block is removed", () => {
    expect(
      inLineEndingsOf({
        previous: "A\r\n\r\nB\r\n\r\nC\n",
        text: "A\n\nB\n",
        lineSeparator: "\r\n",
      }),
    ).toBe("A\r\n\r\nB\n");
  });

  it("writes a whole new body with the line separator", () => {
    expect(inLineEndingsOf({ previous: "", text: "A\n\nB\n", lineSeparator: "\r\n" })).toBe(
      "A\r\n\r\nB\r\n",
    );
  });
});
