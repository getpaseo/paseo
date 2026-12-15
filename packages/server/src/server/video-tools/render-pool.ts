import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, Page } from "playwright-core";
import pLimit from "p-limit";
import type { Logger } from "pino";
import { withTimeout } from "../../utils/promise-timeout.js";
import { terminateWithTreeKill, type TreeKillTarget } from "../../utils/tree-kill.js";
import { createSystemVideoBinaryProbe, resolveChromiumExecutable } from "./binaries.js";
import { checkVideoSceneStatic } from "./static-checker.js";
import type {
  VideoDiagnostics,
  VideoExtractResult,
  VideoInspectSceneOptions,
  VideoKeyframe,
  VideoRenderPool,
  VideoRenderResult,
  VideoRenderSceneOptions,
} from "./types.js";
import { createVirtualClockScript } from "./virtual-clock.js";

export interface VideoChromiumLauncher {
  launch(options: { headless: true; args: string[] }): Promise<Browser>;
}

export interface CreateVideoRenderPoolOptions {
  /** Defaults to `playwright-core`'s Chromium launcher. */
  launcher?: VideoChromiumLauncher;
  logger: Logger;
  maxConcurrentRenders?: number;
  renderTimeoutMs?: number;
  perFrameTimeoutMs?: number;
  terminateProcess?: typeof terminateWithTreeKill;
}

const CLOSE_TIMEOUT_MS = 5_000;
const CHROMIUM_ARGS = [
  "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  "--hide-scrollbars",
  "--mute-audio",
  "--force-color-profile=srgb",
];
const MAX_DIAGNOSTIC_ENTRIES = 100;

interface SceneRenderTarget {
  htmlPath: string;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  signal?: AbortSignal;
}

export class VideoSceneLoadError extends Error {
  constructor(
    readonly htmlPath: string,
    readonly diagnostics: VideoDiagnostics,
    message: string,
  ) {
    super(message);
    this.name = "VideoSceneLoadError";
  }
}

export function createVideoRenderPool(options: CreateVideoRenderPoolOptions): VideoRenderPool {
  const launcher: VideoChromiumLauncher = options.launcher ?? {
    launch: async (launchOptions) => {
      const executablePath = await resolveChromiumExecutable(createSystemVideoBinaryProbe());
      return chromium.launch({ ...launchOptions, executablePath });
    },
  };
  const terminateProcess = options.terminateProcess ?? terminateWithTreeKill;
  const renderTimeoutMs = options.renderTimeoutMs ?? 540_000;
  const perFrameTimeoutMs = options.perFrameTimeoutMs ?? 15_000;
  const limit = pLimit(options.maxConcurrentRenders ?? 2);
  let browser: Browser | null = null;
  let browserLaunch: Promise<Browser> | null = null;
  let isDisposed = false;

  async function getBrowser(): Promise<Browser> {
    if (isDisposed) {
      throw new Error("Video render pool has been disposed");
    }
    if (browser?.isConnected()) {
      return browser;
    }
    browserLaunch ??= launcher.launch({ headless: true, args: CHROMIUM_ARGS });
    try {
      browser = await browserLaunch;
      return browser;
    } catch (error) {
      browserLaunch = null;
      throw error;
    }
  }

  async function withScene(
    scene: SceneRenderTarget,
    run: (page: Page, diagnostics: VideoDiagnostics) => Promise<void>,
  ): Promise<VideoDiagnostics> {
    const launchAbort = createAbortBridge(scene.signal);
    const operation = limit(async () => {
      const diagnostics = createDiagnostics();
      const launchedBrowser = await withTimeout(
        getBrowser(),
        renderTimeoutMs,
        "Launching Chromium for video rendering",
      );
      let context: BrowserContext | null = null;
      let page: Page | null = null;
      try {
        context = await launchedBrowser.newContext({
          viewport: { width: scene.width, height: scene.height },
          deviceScaleFactor: 1,
          timezoneId: "UTC",
          locale: "en-US",
          colorScheme: "light",
          reducedMotion: "no-preference",
          serviceWorkers: "block",
        });
        context.setDefaultTimeout(perFrameTimeoutMs);
        page = await context.newPage();
        captureDiagnostics(page, diagnostics);
        await page.addInitScript({
          content: createVirtualClockScript({
            width: scene.width,
            height: scene.height,
            fps: scene.fps,
            durationMs: scene.durationMs,
          }),
        });
        await page.goto(pathToFileURL(resolve(scene.htmlPath)).href, {
          waitUntil: "load",
          timeout: perFrameTimeoutMs,
        });
        await clockSeek(page, 0, perFrameTimeoutMs);
        await run(page, diagnostics);
        return diagnostics;
      } catch (error) {
        if (launchAbort.signal.aborted) {
          throw abortError();
        }
        throw new VideoSceneLoadError(
          scene.htmlPath,
          diagnostics,
          `Scene ${scene.htmlPath} failed to render: ${(error as Error).message}`,
        );
      } finally {
        await closeQuietly(page, context);
      }
    });

    const label = `Video render of ${scene.htmlPath}`;
    return withTimeout(operation, renderTimeoutMs, label).catch(async (error: unknown) => {
      if (error instanceof Error && error.message === label) {
        launchAbort.abort();
        const stuckBrowser = browser;
        browser = null;
        browserLaunch = null;
        await stuckBrowser?.close().catch(() => undefined);
        await terminateBrowserProcesses(stuckBrowser, terminateProcess);
        throw new VideoRenderTimeoutError(label, renderTimeoutMs);
      }
      throw error;
    });
  }

  return {
    maxConcurrentRenders: options.maxConcurrentRenders ?? 2,

    async inspectScene(scene: VideoInspectSceneOptions): Promise<VideoExtractResult> {
      const staticCheck = await checkVideoSceneStatic({
        htmlPath: scene.htmlPath,
        ...(scene.callerCwd ? { callerCwd: scene.callerCwd } : {}),
      });
      if (staticCheck.errors.length > 0) {
        return {
          htmlPath: staticCheck.htmlPath,
          durationMs: staticCheck.durationMs,
          diagnostics: createDiagnostics(),
          errors: staticCheck.errors,
          warnings: staticCheck.warnings,
          keyframes: [],
        };
      }
      const keyframes: VideoKeyframe[] = [];
      const diagnostics = await withScene(
        { ...scene, fps: 30, durationMs: staticCheck.durationMs ?? 0 },
        async (page) => {
          for (const timestampMs of scene.timestampsMs) {
            if (scene.signal?.aborted) {
              throw abortError();
            }
            await clockSeek(page, timestampMs, perFrameTimeoutMs);
            const pngBuffer = await withTimeout(
              page.screenshot({ type: "png", animations: "disabled", caret: "hide" }),
              perFrameTimeoutMs,
              `Screenshot at ${timestampMs}ms`,
            );
            keyframes.push({ timestampMs, pngBuffer });
          }
        },
      );
      const persisted = scene.outDir ? await persistKeyframes(scene.outDir, keyframes) : keyframes;
      return {
        htmlPath: staticCheck.htmlPath,
        durationMs: staticCheck.durationMs,
        diagnostics,
        errors: [],
        warnings: staticCheck.warnings,
        keyframes: persisted,
      };
    },

    async renderSceneFrames(scene: VideoRenderSceneOptions): Promise<VideoRenderResult> {
      const frameDurationMs = 1000 / scene.fps;
      const diagnostics = await withScene(
        { ...scene, durationMs: (scene.frameCount / scene.fps) * 1000 },
        async (page) => {
          for (let frameIndex = 0; frameIndex < scene.frameCount; frameIndex += 1) {
            if (scene.signal?.aborted) {
              throw abortError();
            }
            await clockSeek(page, frameIndex * frameDurationMs, perFrameTimeoutMs);
            const pngBuffer = await withTimeout(
              page.screenshot({ type: "png", animations: "disabled", caret: "hide" }),
              perFrameTimeoutMs,
              `Frame ${frameIndex} screenshot`,
            );
            await scene.onFrame(frameIndex, pngBuffer);
          }
        },
      );
      return { frameCount: scene.frameCount, fps: scene.fps, diagnostics };
    },

    async dispose(): Promise<void> {
      isDisposed = true;
      limit.clearQueue();
      const pendingBrowser = browser;
      browser = null;
      browserLaunch = null;
      if (!pendingBrowser) {
        return;
      }
      await withTimeout(
        pendingBrowser.close(),
        CLOSE_TIMEOUT_MS,
        "Closing video render browser",
      ).catch(async (error: unknown) => {
        options.logger.warn({ err: error }, "Video render browser did not close cleanly");
        await terminateBrowserProcesses(pendingBrowser, terminateProcess);
      });
    },
  };
}

function createAbortBridge(signal: AbortSignal | undefined): AbortController {
  const controller = new AbortController();
  if (signal?.aborted) {
    controller.abort();
  }
  signal?.addEventListener("abort", () => controller.abort(), { once: true });
  return controller;
}

function createDiagnostics(): VideoDiagnostics {
  return { consoleMessages: [], pageErrors: [], failedRequests: [], httpErrors: [] };
}

function captureDiagnostics(page: Page, diagnostics: VideoDiagnostics): void {
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") {
      pushCapped(diagnostics.consoleMessages, `[${message.type()}] ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => {
    pushCapped(diagnostics.pageErrors, error.message);
  });
  page.on("requestfailed", (request) => {
    const failure = request.failure();
    pushCapped(
      diagnostics.failedRequests,
      `${request.url()}: ${failure?.errorText ?? "request failed"}`,
    );
  });
  page.on("response", (response) => {
    if (response.status() >= 400) {
      pushCapped(diagnostics.httpErrors, `${response.status()} ${response.url()}`);
    }
  });
}

function pushCapped(entries: string[], entry: string): void {
  if (entries.length < MAX_DIAGNOSTIC_ENTRIES) {
    entries.push(entry);
  }
}

async function clockSeek(page: Page, targetMs: number, timeoutMs: number): Promise<void> {
  const seek = page.evaluate(async (timeMs: number) => {
    const video = Reflect.get(globalThis, "__PASEO_VIDEO__") as
      | { seek(targetMs: number): Promise<void> }
      | undefined;
    if (!video) {
      throw new Error("Paseo virtual clock is not installed on this page");
    }
    await video.seek(timeMs);
  }, targetMs);
  await withTimeout(seek, timeoutMs, `Seeking the scene to ${targetMs}ms`);
}

async function persistKeyframes(
  outDir: string,
  keyframes: VideoKeyframe[],
): Promise<VideoKeyframe[]> {
  await mkdir(outDir, { recursive: true });
  return Promise.all(
    keyframes.map(async (keyframe) => {
      const path = resolve(outDir, `frame-${String(keyframe.timestampMs).padStart(6, "0")}ms.png`);
      await writeFile(path, keyframe.pngBuffer);
      return { ...keyframe, path };
    }),
  );
}

async function closeQuietly(page: Page | null, context: BrowserContext | null): Promise<void> {
  if (page) {
    await withTimeout(page.close(), CLOSE_TIMEOUT_MS, "Closing video render page").catch(
      () => undefined,
    );
  }
  if (context) {
    await withTimeout(context.close(), CLOSE_TIMEOUT_MS, "Closing video render context").catch(
      () => undefined,
    );
  }
}

/**
 * Playwright exposes the launched browser process at runtime, but playwright-core's types no longer
 * declare it. Only the pid, exit state, and kill are used, so the runtime check is enough.
 */
interface BrowserProcessAccess {
  process(): TreeKillTarget;
}

function browserProcess(browser: Browser): TreeKillTarget | null {
  const access = browser as Browser & Partial<BrowserProcessAccess>;
  return typeof access.process === "function" ? access.process() : null;
}

/** Kills the browser and every helper it spawned, for when a graceful close hangs. */
async function terminateBrowserProcesses(
  browser: Browser | null,
  terminateProcess: typeof terminateWithTreeKill,
): Promise<void> {
  if (!browser?.isConnected()) {
    return;
  }
  const child = browserProcess(browser);
  if (child) {
    await terminateProcess(child, { gracefulTimeoutMs: 1_000 });
  }
}

export class VideoRenderTimeoutError extends Error {
  constructor(
    label: string,
    readonly timeoutMs: number,
  ) {
    super(label);
    this.name = "VideoRenderTimeoutError";
  }
}

function abortError(): Error {
  const error = new Error("Video render aborted");
  error.name = "AbortError";
  return error;
}
