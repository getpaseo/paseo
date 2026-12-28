import { describe, expect, it, vi } from "vitest";
import { openForgeUrl } from "./open-forge-url";

describe("openForgeUrl", () => {
  it("opens http and https forge URLs and ignores non-HTTP schemes", async () => {
    const opened: string[] = [];
    const opener = vi.fn(async (url: string) => {
      opened.push(url);
    });

    await openForgeUrl("https://github.com/getpaseo/paseo/actions/runs/1", opener);
    await openForgeUrl("http://gitea.local/org/repo/pulls/2", opener);
    await openForgeUrl("vscode://file/tmp/a.ts", opener);
    await openForgeUrl("paseo://h/s1/agent/a1", opener);
    await openForgeUrl("javascript:alert(1)", opener);
    await openForgeUrl(null, opener);
    await openForgeUrl(undefined, opener);

    expect(opened).toEqual([
      "https://github.com/getpaseo/paseo/actions/runs/1",
      "http://gitea.local/org/repo/pulls/2",
    ]);
  });
});
