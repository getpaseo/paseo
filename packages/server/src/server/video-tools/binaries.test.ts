import { describe, expect, test } from "vitest";
import {
  resolveChromiumExecutable,
  resolveFfmpegBinaries,
  VideoBinaryMissingError,
} from "./binaries.js";

interface FakeProbeOptions {
  env?: Record<string, string | undefined>;
  onPath?: string[];
  existing?: string[];
  platform?: NodeJS.Platform;
  playwrightChromiumPath?: string;
}

function fakeProbe(options: FakeProbeOptions) {
  const existing = new Set(options.existing ?? []);
  return {
    env: options.env ?? {},
    platform: options.platform ?? "linux",
    which: async (command: string) => {
      if ((options.onPath ?? []).includes(command)) {
        return `/usr/bin/${command}`;
      }
      throw new Error(`not found: ${command}`);
    },
    exists: async (path: string) => existing.has(path),
    ...(options.playwrightChromiumPath
      ? { playwrightChromiumPath: () => options.playwrightChromiumPath as string }
      : {}),
  };
}

describe("resolveChromiumExecutable", () => {
  test("prefers PASEO_VIDEO_CHROMIUM when it exists", async () => {
    const probe = fakeProbe({
      env: { PASEO_VIDEO_CHROMIUM: "/opt/chrome" },
      existing: ["/opt/chrome"],
      onPath: ["chromium"],
    });
    await expect(resolveChromiumExecutable(probe)).resolves.toBe("/opt/chrome");
  });

  test("fails loudly when PASEO_VIDEO_CHROMIUM points at nothing", async () => {
    const probe = fakeProbe({ env: { PASEO_VIDEO_CHROMIUM: "/opt/missing-chrome" } });
    await expect(resolveChromiumExecutable(probe)).rejects.toThrow(
      /PASEO_VIDEO_CHROMIUM points to \/opt\/missing-chrome/,
    );
  });

  test("falls back to a system command on PATH", async () => {
    const probe = fakeProbe({ onPath: ["google-chrome"] });
    await expect(resolveChromiumExecutable(probe)).resolves.toBe("/usr/bin/google-chrome");
  });

  test("uses Playwright's Chromium build only when it is already on disk", async () => {
    const probe = fakeProbe({
      existing: ["/ms-playwright/chromium/chrome"],
      playwrightChromiumPath: "/ms-playwright/chromium/chrome",
    });
    await expect(resolveChromiumExecutable(probe)).resolves.toBe("/ms-playwright/chromium/chrome");
  });

  test("throws an actionable error without downloading anything", async () => {
    const probe = fakeProbe({ playwrightChromiumPath: "/ms-playwright/chromium/chrome" });
    const error = await resolveChromiumExecutable(probe).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(VideoBinaryMissingError);
    expect((error as Error).message).toContain("PASEO_VIDEO_CHROMIUM");
    expect((error as Error).message).toContain("never downloads");
  });
});

describe("resolveFfmpegBinaries", () => {
  test("resolves ffmpeg and ffprobe from PATH", async () => {
    const probe = fakeProbe({ onPath: ["ffmpeg", "ffprobe"] });
    await expect(resolveFfmpegBinaries(probe)).resolves.toEqual({
      ffmpegPath: "/usr/bin/ffmpeg",
      ffprobePath: "/usr/bin/ffprobe",
    });
  });

  test("honours PASEO_FFMPEG / PASEO_FFPROBE overrides", async () => {
    const probe = fakeProbe({
      env: { PASEO_FFMPEG: "/custom/ffmpeg", PASEO_FFPROBE: "/custom/ffprobe" },
      existing: ["/custom/ffmpeg", "/custom/ffprobe"],
      onPath: ["ffmpeg", "ffprobe"],
    });
    await expect(resolveFfmpegBinaries(probe)).resolves.toEqual({
      ffmpegPath: "/custom/ffmpeg",
      ffprobePath: "/custom/ffprobe",
    });
  });

  test("names the missing binary and the env override", async () => {
    const probe = fakeProbe({ onPath: ["ffmpeg"] });
    await expect(resolveFfmpegBinaries(probe)).rejects.toThrow(/ffprobe.*PASEO_FFPROBE/);
  });
});
