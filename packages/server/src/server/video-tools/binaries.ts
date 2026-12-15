import { access } from "node:fs/promises";
import { join } from "node:path";
import which from "which";
import { chromium } from "playwright-core";
import type { VideoBinaryPaths, VideoBinaryResolution } from "./types.js";

export interface VideoBinaryProbe {
  env: Readonly<Record<string, string | undefined>>;
  /** Resolves a bare command name against PATH. Throws when the command is not found. */
  which: (command: string) => Promise<string>;
  exists: (path: string) => Promise<boolean>;
  platform?: NodeJS.Platform;
  /** Playwright's computed Chromium path, returned even when the browser is not installed. */
  playwrightChromiumPath?: () => string;
}

export class VideoBinaryMissingError extends Error {
  constructor(
    readonly binary: string,
    message: string,
  ) {
    super(message);
    this.name = "VideoBinaryMissingError";
  }
}

const CHROMIUM_COMMANDS = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "msedge",
];
const CHROMIUM_LINUX_PATHS = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/snap/bin/chromium",
  "/opt/google/chrome/chrome",
  "/usr/bin/microsoft-edge",
];
const CHROMIUM_MACOS_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];
const CHROMIUM_WINDOWS_FOLDERS = [
  ["Google", "Chrome", "Application", "chrome.exe"],
  ["Microsoft", "Edge", "Application", "msedge.exe"],
];

const CHROMIUM_MESSAGE = [
  "No Chromium executable found for video rendering.",
  "Install Chrome or Chromium, or set PASEO_VIDEO_CHROMIUM to its executable path.",
  "Paseo never downloads a browser implicitly.",
].join(" ");

export async function resolveVideoBinaries(
  probe: VideoBinaryProbe = createSystemVideoBinaryProbe(),
): Promise<VideoBinaryResolution> {
  const chromiumExecutablePath = await resolveChromiumExecutable(probe);
  const { ffmpegPath, ffprobePath } = await resolveFfmpegBinaries(probe);
  return { chromiumExecutablePath, ffmpegPath, ffprobePath };
}

export function createSystemVideoBinaryProbe(
  env: Readonly<Record<string, string | undefined>> = process.env,
): VideoBinaryProbe {
  const playwrightChromiumPath = chromium.executablePath();
  return {
    env,
    which: async (command) => {
      const matches = await which(command, { all: true, path: env.PATH });
      return matches[0];
    },
    exists: pathExists,
    platform: process.platform,
    playwrightChromiumPath: () => playwrightChromiumPath,
  };
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function resolveChromiumExecutable(probe: VideoBinaryProbe): Promise<string> {
  const envPath = probe.env.PASEO_VIDEO_CHROMIUM;
  if (envPath) {
    if (!(await probe.exists(envPath))) {
      throw new VideoBinaryMissingError(
        "chromium",
        `PASEO_VIDEO_CHROMIUM points to ${envPath}, which does not exist. Fix or unset it.`,
      );
    }
    return envPath;
  }

  const fromPath = await firstOnPath(probe, CHROMIUM_COMMANDS);
  if (fromPath) {
    return fromPath;
  }

  for (const path of systemChromiumPaths(probe)) {
    if (await probe.exists(path)) {
      return path;
    }
  }

  const playwrightPath = probe.playwrightChromiumPath?.();
  if (playwrightPath && (await probe.exists(playwrightPath))) {
    return playwrightPath;
  }

  throw new VideoBinaryMissingError("chromium", CHROMIUM_MESSAGE);
}

export async function resolveFfmpegBinaries(probe: VideoBinaryProbe): Promise<VideoBinaryPaths> {
  const ffmpegPath = await resolveNamedBinary(probe, "ffmpeg", "PASEO_FFMPEG");
  const ffprobePath = await resolveNamedBinary(probe, "ffprobe", "PASEO_FFPROBE");
  return { ffmpegPath, ffprobePath };
}

async function resolveNamedBinary(
  probe: VideoBinaryProbe,
  binary: string,
  envVariable: string,
): Promise<string> {
  const envPath = probe.env[envVariable];
  if (envPath) {
    if (!(await probe.exists(envPath))) {
      throw new VideoBinaryMissingError(
        binary,
        `${envVariable} points to ${envPath}, which does not exist. Fix or unset it.`,
      );
    }
    return envPath;
  }

  const fromPath = await firstOnPath(probe, [binary]);
  if (fromPath) {
    return fromPath;
  }

  throw new VideoBinaryMissingError(
    binary,
    `No ${binary} executable found on PATH. Install FFmpeg or set ${envVariable} to its executable path.`,
  );
}

async function firstOnPath(probe: VideoBinaryProbe, commands: string[]): Promise<string | null> {
  for (const command of commands) {
    try {
      return await probe.which(command);
    } catch {
      continue;
    }
  }
  return null;
}

function systemChromiumPaths(probe: VideoBinaryProbe): string[] {
  if (probe.platform === "darwin") {
    return CHROMIUM_MACOS_PATHS;
  }
  if (probe.platform === "win32") {
    const roots = [probe.env.PROGRAMFILES, probe.env["PROGRAMFILES(X86)"], probe.env.LOCALAPPDATA];
    const rootsPresent = roots.filter((root): root is string => Boolean(root));
    return rootsPresent.flatMap((root) =>
      CHROMIUM_WINDOWS_FOLDERS.map((segments) => join(root, ...segments)),
    );
  }
  return CHROMIUM_LINUX_PATHS;
}
