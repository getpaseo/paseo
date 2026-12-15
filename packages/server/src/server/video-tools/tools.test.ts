import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type {
  PaseoToolConfig,
  PaseoToolExecutionContext,
  PaseoToolResult,
} from "../agent/tools/types.js";
import { resolveVideoBinaries } from "./binaries.js";
import { assembleScenesToMp4, createFfmpegProbe, encodePngStreamToMp4 } from "./ffmpeg.js";
import { createVideoRenderPool } from "./render-pool.js";
import { checkVideoSceneStatic, isPathInside, PASEO_DURATION_META } from "./static-checker.js";
import { registerVideoTools, VideoWorkspacePathError } from "./tools.js";
import type {
  RegisterVideoToolsOptions,
  VideoBinaryResolution,
  VideoCallerAgentContext,
  VideoDiagnostics,
  VideoExtractResult,
  VideoRenderPool,
  VideoToolName,
} from "./types.js";

const tempDirs: string[] = [];

function tempWorkspace(): string {
  const directory = mkdtempSync(join(tmpdir(), "paseo-video-tools-"));
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

interface RegisteredTool {
  config: PaseoToolConfig;
  handler: (input: unknown, context: PaseoToolExecutionContext) => Promise<PaseoToolResult>;
}

class ToolRegistry {
  readonly tools = new Map<VideoToolName, RegisteredTool>();

  readonly registerTool = (
    name: VideoToolName,
    config: PaseoToolConfig,
    handler: RegisteredTool["handler"],
  ): void => {
    this.tools.set(name, { config, handler });
  };

  async call(name: VideoToolName, input: unknown): Promise<PaseoToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`Tool ${name} is not registered`);
    }
    return tool.handler(input, {});
  }
}

class FakeRenderPool implements VideoRenderPool {
  readonly maxConcurrentRenders = 2;
  readonly inspectCalls: Array<{ timestampsMs: number[]; outDir: string | undefined }> = [];
  result: VideoExtractResult = {
    htmlPath: "",
    durationMs: 3000,
    diagnostics: emptyDiagnostics(),
    errors: [],
    warnings: [],
    keyframes: [],
  };

  async inspectScene(
    options: Parameters<VideoRenderPool["inspectScene"]>[0],
  ): Promise<VideoExtractResult> {
    this.inspectCalls.push({ timestampsMs: options.timestampsMs, outDir: options.outDir });
    return { ...this.result, htmlPath: options.htmlPath };
  }

  async renderSceneFrames(): Promise<never> {
    throw new Error("renderSceneFrames is not exercised in tools tests");
  }

  async dispose(): Promise<void> {}
}

const BINARIES: VideoBinaryResolution = {
  chromiumExecutablePath: "/usr/bin/chromium",
  ffmpegPath: "/usr/bin/ffmpeg",
  ffprobePath: "/usr/bin/ffprobe",
};

const CALLER: VideoCallerAgentContext = { id: "agent-1", cwd: "/tmp" };

function emptyDiagnostics(): VideoDiagnostics {
  return { consoleMessages: [], pageErrors: [], failedRequests: [], httpErrors: [] };
}

function createTools(options: {
  callerAgent?: VideoCallerAgentContext | null;
  resolveBinaries?: () => Promise<VideoBinaryResolution>;
  renderPool?: FakeRenderPool;
}): ToolRegistry {
  const registry = new ToolRegistry();
  const renderPool = options.renderPool ?? new FakeRenderPool();
  registerVideoTools(
    {
      registerTool: registry.registerTool,
      renderPool,
      resolveCallerAgent: () => options.callerAgent ?? null,
      getBreezeblueConfig: () => ({ baseUrl: "https://api.breeze.blue" }),
      logger: silentLogger(),
    },
    { resolveBinaries: options.resolveBinaries ?? (async () => BINARIES) },
  );
  return registry;
}

function silentLogger(): RegisterVideoToolsOptions["logger"] {
  const noop = () => undefined;
  return {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    trace: noop,
    fatal: noop,
    child: () => silentLogger(),
    level: "silent",
  } as unknown as RegisterVideoToolsOptions["logger"];
}

describe("video tool registration", () => {
  test("registers exactly the six video tools", () => {
    const registry = createTools({ callerAgent: CALLER });
    expect([...registry.tools.keys()]).toEqual([
      "video_tts_list_voices",
      "video_tts_breezeblue",
      "video_check_scene",
      "video_extract_keyframes",
      "video_render_scene",
      "video_assemble",
    ]);
  });

  test("rejects inputs outside the schema", async () => {
    const registry = createTools({ callerAgent: CALLER });
    await expect(
      registry.call("video_extract_keyframes", { htmlPath: "scene.html", inlineImagesLimit: 9 }),
    ).rejects.toThrow(/inlineImagesLimit/);
    await expect(
      registry.call("video_render_scene", { htmlPath: "", outPath: "a.mp4" }),
    ).rejects.toThrow();
    await expect(registry.call("video_assemble", { outPath: "a.mp4", scenes: [] })).rejects.toThrow(
      /scenes/,
    );
  });
});

describe("workspace path containment", () => {
  test("rejects a scene path that escapes the caller workspace", async () => {
    const workspace = tempWorkspace();
    const registry = createTools({ callerAgent: { id: "a", cwd: workspace } });
    await expect(
      registry.call("video_check_scene", { htmlPath: "../outside.html" }),
    ).rejects.toBeInstanceOf(VideoWorkspacePathError);
    await expect(
      registry.call("video_render_scene", { htmlPath: "/etc/passwd", outPath: "out.mp4" }),
    ).rejects.toBeInstanceOf(VideoWorkspacePathError);
  });

  test("rejects an outDir that escapes the caller workspace through a symlink", async () => {
    const workspace = tempWorkspace();
    const outside = tempWorkspace();
    symlinkSync(outside, join(workspace, "linked"));
    writeFileSync(join(workspace, "scene.html"), "<html></html>");
    const registry = createTools({ callerAgent: { id: "a", cwd: workspace } });
    await expect(
      registry.call("video_extract_keyframes", { htmlPath: "scene.html", outDir: "linked/frames" }),
    ).rejects.toBeInstanceOf(VideoWorkspacePathError);
  });

  test("runs a scene inside the workspace through static checks", async () => {
    const workspace = tempWorkspace();
    writeFileSync(
      join(workspace, "scene.html"),
      `<meta name="paseo-video-duration" content="2000"><img src="logo.png">`,
    );
    const registry = createTools({ callerAgent: { id: "a", cwd: workspace } });
    const result = await registry.call("video_check_scene", { htmlPath: "scene.html" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Error [missing_local_asset]");
  });

  test("names the workspace when the caller agent is missing", async () => {
    const registry = createTools({ callerAgent: null });
    await expect(registry.call("video_check_scene", { htmlPath: "scene.html" })).rejects.toThrow(
      /Video tools need a caller agent/,
    );
  });
});

describe("video_extract_keyframes", () => {
  test("caps inline image blocks at inlineImagesLimit and still reports every keyframe", async () => {
    const workspace = tempWorkspace();
    writeFileSync(join(workspace, "scene.html"), "<html></html>");
    const renderPool = new FakeRenderPool();
    renderPool.result = {
      ...renderPool.result,
      keyframes: [0, 500, 1000, 1500, 2000, 2500].map((timestampMs) => ({
        timestampMs,
        pngBuffer: Buffer.from(`png-${timestampMs}`),
        path: `/workspace/previews/scene/frame-${timestampMs}ms.png`,
      })),
    };
    const registry = createTools({ callerAgent: { id: "a", cwd: workspace }, renderPool });

    const defaultResult = await registry.call("video_extract_keyframes", {
      htmlPath: "scene.html",
    });
    expect(defaultResult.content.filter((block) => block.type === "image")).toHaveLength(4);

    const cappedResult = await registry.call("video_extract_keyframes", {
      htmlPath: "scene.html",
      inlineImagesLimit: 2,
    });
    expect(cappedResult.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining("Captured 6 keyframes into"),
      },
      { type: "image", data: Buffer.from("png-0").toString("base64"), mimeType: "image/png" },
      { type: "image", data: Buffer.from("png-500").toString("base64"), mimeType: "image/png" },
    ]);
    expect(renderPool.inspectCalls[0].outDir).toBe(join(workspace, "previews", "scene"));
  });

  test("defaults capture times across the declared duration", async () => {
    const workspace = tempWorkspace();
    writeFileSync(
      join(workspace, "scene.html"),
      `<meta name="paseo-video-duration" content="3000">`,
    );
    const renderPool = new FakeRenderPool();
    const registry = createTools({ callerAgent: { id: "a", cwd: workspace }, renderPool });
    await registry.call("video_extract_keyframes", { htmlPath: "scene.html" });
    expect(renderPool.inspectCalls[0].timestampsMs).toEqual([0, 1483, 2967]);
  });

  test("stops before rendering when the static check reports errors", async () => {
    const workspace = tempWorkspace();
    writeFileSync(join(workspace, "scene.html"), `<script src="missing.js"></script>`);
    const renderPool = new FakeRenderPool();
    const registry = createTools({ callerAgent: { id: "a", cwd: workspace }, renderPool });
    const result = await registry.call("video_extract_keyframes", { htmlPath: "scene.html" });
    expect(result.isError).toBe(true);
    expect(renderPool.inspectCalls).toHaveLength(0);
  });
});

describe("binary availability", () => {
  test("propagates the missing-binary error from video_render_scene", async () => {
    const workspace = tempWorkspace();
    writeFileSync(
      join(workspace, "scene.html"),
      `<meta name="paseo-video-duration" content="1000">`,
    );
    const { VideoBinaryMissingError } = await import("./binaries.js");
    const registry = createTools({
      callerAgent: { id: "a", cwd: workspace },
      resolveBinaries: async () => {
        throw new VideoBinaryMissingError("ffmpeg", "No ffmpeg executable found on PATH.");
      },
    });
    await expect(
      registry.call("video_render_scene", { htmlPath: "scene.html", outPath: "out.mp4" }),
    ).rejects.toThrow("No ffmpeg executable found on PATH.");
  });

  test("reports a scene without a declared duration instead of guessing", async () => {
    const workspace = tempWorkspace();
    writeFileSync(join(workspace, "scene.html"), "<html></html>");
    const registry = createTools({ callerAgent: { id: "a", cwd: workspace } });
    const result = await registry.call("video_render_scene", {
      htmlPath: "scene.html",
      outPath: "out.mp4",
    });
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: `The scene does not declare <meta name="${PASEO_DURATION_META}" content="<ms>">; pass durationMs explicitly.`,
        },
      ],
      isError: true,
    });
  });
});

describe("exports", () => {
  test("exposes the pool factory and static checker helpers", async () => {
    expect(createVideoRenderPool).toBeTypeOf("function");
    expect(assembleScenesToMp4).toBeTypeOf("function");
    expect(createFfmpegProbe).toBeTypeOf("function");
    expect(encodePngStreamToMp4).toBeTypeOf("function");
    expect(resolveVideoBinaries).toBeTypeOf("function");
    expect(checkVideoSceneStatic).toBeTypeOf("function");
    await expect(isPathInside("/tmp/ws", "/tmp/ws/a.html")).resolves.toBe(true);
  });
});
