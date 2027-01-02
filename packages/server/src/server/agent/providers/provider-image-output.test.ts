import { AsyncLocalStorage, createHook } from "node:async_hooks";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  statSync,
  readFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import MarkdownIt from "markdown-it";
import { projectTimelineRows } from "../timeline-projection.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  MAX_PROVIDER_IMAGE_BYTES,
  isProviderImageMarkdown,
  materializeToolCallImages,
  renderProviderImageOutputAsAssistantMarkdown,
  resolveToolCallImages,
  sanitizeToolCallImagePath,
  sanitizeToolCallImageUrl,
} from "./provider-image-output.js";

const HASH = "a".repeat(64);

// Materialized images live under the paseo home now, so without this every test
// run would read and delete the developer's real provider images.
const originalPaseoHome = process.env.PASEO_HOME;
let testHome: string | null = null;
let materializeProviderImage: typeof import("./provider-image-output.js").materializeProviderImage;

function useTempPaseoHome(): string {
  testHome = mkdtempSync(path.join(os.tmpdir(), "paseo-provider-images-"));
  process.env.PASEO_HOME = testHome;
  return testHome;
}

function attachmentsDir(): string {
  if (!testHome) {
    throw new Error("useTempPaseoHome() must run before reading the attachments dir.");
  }
  return path.join(testHome, "paseo-attachments");
}

async function renderImageMarkdown(imagePath: string): Promise<string> {
  const item = await renderProviderImageOutputAsAssistantMarkdown({ path: imagePath });
  if (!item || item.type !== "assistant_message") {
    throw new Error("Expected provider image output to render as assistant markdown.");
  }
  return item.text;
}

describe("isProviderImageMarkdown", () => {
  test("matches the markdown emitted for a materialized attachment", () => {
    expect(isProviderImageMarkdown(`![Image](/tmp/paseo-attachments/${HASH}.png)`)).toBe(true);
    expect(isProviderImageMarkdown(`![Image](/tmp/paseo-attachments-a1B2c3/${HASH}.png)`)).toBe(
      true,
    );
    expect(isProviderImageMarkdown(`![Image](/tmp/paseo-attachments/user-1000/${HASH}.png)`)).toBe(
      true,
    );
    expect(isProviderImageMarkdown(`![shot](/var/folders/x/paseo-attachments/${HASH}.webp)`)).toBe(
      true,
    );
    // Windows: backslash path separators are doubled by escapeMarkdownImageSource.
    expect(
      isProviderImageMarkdown(
        `![Image](C:\\\\Users\\\\me\\\\AppData\\\\Local\\\\Temp\\\\paseo-attachments\\\\${HASH}.png)`,
      ),
    ).toBe(true);
  });

  test("emits Windows file paths as file URIs", async () => {
    const markdown = await renderImageMarkdown(
      `C:\\Users\\me\\AppData\\Local\\Temp\\paseo-attachments\\${HASH}.png`,
    );

    expect(markdown).toBe(
      `\n\n![Image](file:///C:/Users/me/AppData/Local/Temp/paseo-attachments/${HASH}.png)\n\n`,
    );
    expect(isProviderImageMarkdown(markdown)).toBe(true);
  });

  test("emits POSIX file paths with spaces as valid file URI markdown", async () => {
    const markdown = await renderImageMarkdown(
      "/home/user/Projects/Project With Spaces/screenshot.png",
    );

    expect(markdown).toBe(
      "\n\n![Image](file:///home/user/Projects/Project%20With%20Spaces/screenshot.png)\n\n",
    );
  });

  test("encodes URI-significant characters in POSIX file paths", async () => {
    const markdown = await renderImageMarkdown("/tmp/screenshot#1?draft.png");

    expect(markdown).toBe("\n\n![Image](file:///tmp/screenshot%231%3Fdraft.png)\n\n");
  });

  test.each([
    ["drive path", "C:\\foo\\bar.png", "file:///C:/foo/bar.png"],
    ["extended-length local drive path", "\\\\?\\C:\\foo\\bar.png", "file:///C:/foo/bar.png"],
    [
      "UNC backslash path",
      "\\\\wsl.localhost\\Ubuntu\\home\\me\\proj\\shot.png",
      "file://wsl.localhost/Ubuntu/home/me/proj/shot.png",
    ],
    [
      "UNC forward-slash path",
      "//wsl.localhost/Ubuntu/home/me/proj/shot.png",
      "file://wsl.localhost/Ubuntu/home/me/proj/shot.png",
    ],
    [
      "extended UNC path",
      "\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\me\\proj\\shot.png",
      "file://wsl.localhost/Ubuntu/home/me/proj/shot.png",
    ],
    [
      "UNC file URI",
      "file://wsl.localhost/Ubuntu/home/me/proj/shot.png",
      "file://wsl.localhost/Ubuntu/home/me/proj/shot.png",
    ],
  ])("formats %s in provider markdown output", async (_label, imagePath, expectedUri) => {
    expect(await renderImageMarkdown(imagePath)).toBe(`\n\n![Image](${expectedUri})\n\n`);
  });

  test.each([
    ["Win32 device pipe path", "\\\\.\\pipe\\foo"],
    ["Win32 forward-slash device pipe path", "//./pipe/foo"],
    ["Win32 volume device path", "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}"],
    ["Win32 globalroot device path", "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\x.png"],
    ["malformed file URI without share", "file://host"],
    ["single-slash file URI", "file:/tmp/x.png"],
    ["device path in file URI", "file:///\\\\.\\pipe\\foo"],
  ])("omits %s in provider markdown output", async (_label, imagePath) => {
    expect(await renderProviderImageOutputAsAssistantMarkdown({ path: imagePath })).toEqual({
      type: "assistant_message",
      text: "Image output was omitted because it was not available as a file path or URL.",
    });
  });

  test("returns null when no path, url, or data is provided", async () => {
    expect(await renderProviderImageOutputAsAssistantMarkdown({})).toBeNull();
  });

  test("preserves local drive file URIs and HTTPS URLs in provider markdown output", async () => {
    expect(await renderImageMarkdown("file:///C:/foo/bar.png")).toBe(
      "\n\n![Image](file:///C:/foo/bar.png)\n\n",
    );
    expect(await renderImageMarkdown("file:///tmp/chart.png?v=1#preview")).toBe(
      "\n\n![Image](file:///tmp/chart.png)\n\n",
    );
    expect(await renderImageMarkdown("file:///tmp/screenshot%231%3Fdraft.png?v=2#preview")).toBe(
      "\n\n![Image](file:///tmp/screenshot%231%3Fdraft.png)\n\n",
    );
    expect(await renderImageMarkdown("\\\\?\\C:\\foo\\bar.png")).toBe(
      "\n\n![Image](file:///C:/foo/bar.png)\n\n",
    );
    expect(
      await renderProviderImageOutputAsAssistantMarkdown({ url: "https://example.com/a.png" }),
    ).toEqual({
      type: "assistant_message",
      text: "\n\n![Image](https://example.com/a.png)\n\n",
    });
  });

  test("rejects user-authored markdown that is not a materialized attachment", () => {
    // No content hash — a hand-written path, not something the writer produced.
    expect(isProviderImageMarkdown("![diagram](./paseo-attachments/notes.png)")).toBe(false);
    expect(isProviderImageMarkdown("![logo](https://example.com/logo.png)")).toBe(false);
    // Image markdown that does not start the text.
    expect(isProviderImageMarkdown("see the chart: ![chart](x.png)")).toBe(false);
  });
});

beforeEach(async () => {
  useTempPaseoHome();
  vi.resetModules();
  ({ materializeProviderImage } = await import("./provider-image-output.js"));
});

afterEach(() => {
  if (originalPaseoHome === undefined) {
    delete process.env.PASEO_HOME;
  } else {
    process.env.PASEO_HOME = originalPaseoHome;
  }
  if (testHome) {
    rmSync(testHome, { recursive: true, force: true });
    testHome = null;
  }
});

describe("materializeProviderImage", () => {
  test("recreates the private directory if the cached directory is removed", async () => {
    const first = await materializeProviderImage({
      data: "YWJjMTIz",
      mimeType: "image/png",
    });
    expect(existsSync(first.path)).toBe(true);

    rmSync(path.dirname(first.path), { recursive: true, force: true });

    const second = await materializeProviderImage({
      data: "ZGVmNDU2",
      mimeType: "image/png",
    });

    expect(existsSync(second.path)).toBe(true);
  });

  test("stores images in a stable directory under the paseo home", async () => {
    const result = await materializeProviderImage({ data: "YWJjMTIz", mimeType: "image/png" });

    // A fixed directory, not a per-process mkdtemp one — the old shape is what
    // let the OS reap these images out from under the app after ~3 days.
    expect(path.dirname(result.path)).toBe(attachmentsDir());
    expect(path.basename(path.dirname(result.path))).toBe("paseo-attachments");
    // Mode assertions live in the .posix suite: Windows ignores mkdir/writeFile
    // modes and reports 0o666, so asserting them here fails on that runner.
  });

  test("is idempotent for the same bytes across daemon restarts", async () => {
    const first = await materializeProviderImage({ data: "YWJjMTIz", mimeType: "image/png" });

    // Reload the module while retaining the files from the previous instance.
    vi.resetModules();
    const restarted = await import("./provider-image-output.js");
    const second = await restarted.materializeProviderImage({
      data: "YWJjMTIz",
      mimeType: "image/png",
    });

    expect(second.path).toBe(first.path);
    expect(readdirSync(attachmentsDir())).toHaveLength(1);
  });

  test("emits markdown that isProviderImageMarkdown still recognizes", async () => {
    const item = await renderProviderImageOutputAsAssistantMarkdown(
      { data: "YWJjMTIz", mimeType: "image/png" },
      { materialize: materializeProviderImage },
    );

    if (!item || item.type !== "assistant_message") {
      throw new Error("Expected provider image output to render as assistant markdown.");
    }
    expect(isProviderImageMarkdown(item.text)).toBe(true);
  });

  // The whole point of moving out of the temp dir is that nothing deletes these
  // behind the user's back. An age-based sweep would reintroduce that on a
  // longer fuse, because mtime cannot tell a referenced image from an abandoned
  // one and reading a transcript never touches the file.
  test("keeps images no matter how old they are", async () => {
    const image = await materializeProviderImage({ data: "YWJjMTIz", mimeType: "image/png" });
    const longAgoSeconds = Date.now() / 1000 - 365 * 24 * 60 * 60;
    utimesSync(image.path, longAgoSeconds, longAgoSeconds);

    // Reloading the module must not sweep images referenced by older transcripts.
    vi.resetModules();
    const restarted = await import("./provider-image-output.js");
    await restarted.materializeProviderImage({ data: "Z2hpNzg5", mimeType: "image/png" });

    expect(existsSync(image.path)).toBe(true);
  });
});

describe("provider image paragraph boundaries", () => {
  test.each(["", "\n"])("keeps image outputs separate from prose ending in %j", async (ending) => {
    const image = await renderProviderImageOutputAsAssistantMarkdown({
      url: "https://example.com/chart.png",
    });
    if (!image) throw new Error("Expected image output");
    const projected = projectTimelineRows({
      mode: "projected",
      rows: [
        {
          seq: 1,
          timestamp: "2026-10-16T15:08:23Z",
          item: { type: "assistant_message", text: `Before${ending}`, messageId: "commentary" },
        },
        { seq: 2, timestamp: "2026-10-16T15:08:24Z", item: image },
        {
          seq: 3,
          timestamp: "2026-10-16T15:08:25Z",
          item: { type: "assistant_message", text: "After" },
        },
      ],
    });
    expect(projected).toHaveLength(1);
    const item = projected[0]!.item;
    if (item.type !== "assistant_message") throw new Error("Expected assistant message");
    const paragraphs = new MarkdownIt()
      .parse(item.text, {})
      .filter((token) => token.type === "inline");
    expect(paragraphs.map((token) => token.content)).toEqual([
      "Before",
      "![Image](https://example.com/chart.png)",
      "After",
    ]);
  });
});

test("materialized image output retains paragraph boundaries and attachment recognition", async () => {
  const item = await renderProviderImageOutputAsAssistantMarkdown(
    { data: "YWJjMTIz", mimeType: "image/png" },
    { materialize: async () => ({ path: `/tmp/paseo-attachments/${HASH}.png` }) },
  );
  expect(item).toEqual({
    type: "assistant_message",
    text: `\n\n![Image](file:///tmp/paseo-attachments/${HASH}.png)\n\n`,
  });
  if (!item || item.type !== "assistant_message") throw new Error("Expected image output");
  expect(isProviderImageMarkdown(item.text)).toBe(true);
});

test("repeated content is reused without rewriting the attachment", async () => {
  const image = {
    data: Buffer.from("dedupe regression").toString("base64"),
    mimeType: "image/png",
  };
  const first = await materializeProviderImage(image);
  const before = statSync(first.path, { bigint: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = await materializeProviderImage(image);
  expect(second.path).toBe(first.path);
  expect(statSync(second.path, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
});

test("64 MiB materialization leaves the event loop responsive and preserves bytes", async () => {
  const bytes = Buffer.alloc(64 * 1024 * 1024, 37);
  const data = bytes.toString("base64");
  const materializing = new AsyncLocalStorage<boolean>();
  let loopAdvanced = false;
  let yieldedBeforeFilesystem: boolean | undefined;
  const hook = createHook({
    init(_id, type) {
      // The first filesystem request follows hashing. A later turn could
      // come from filesystem I/O even if hashing blocked the event loop.
      if (
        type === "FSREQPROMISE" &&
        materializing.getStore() &&
        yieldedBeforeFilesystem === undefined
      ) {
        yieldedBeforeFilesystem = loopAdvanced;
      }
    },
  });
  const probe = setImmediate(() => {
    loopAdvanced = true;
  });
  hook.enable();
  try {
    const result = await materializing.run(true, () =>
      materializeProviderImage({ data, mimeType: "image/png" }),
    );
    try {
      expect(yieldedBeforeFilesystem).toBe(true);
      expect(readFileSync(result.path).equals(bytes)).toBe(true);
    } finally {
      rmSync(result.path, { force: true });
    }
  } finally {
    hook.disable();
    clearImmediate(probe);
  }
});

test("preserves base64 decoding across whitespace and chunk boundaries", async () => {
  const bytes = Buffer.alloc(1024 * 1024, 123);
  const base64 = bytes.toString("base64");
  const data = base64.match(/.{1,77}/g)!.join("\n");
  const result = await materializeProviderImage({ data, mimeType: "image/png" });
  expect(readFileSync(result.path).equals(bytes)).toBe(true);
});

test("rejects oversized materialization before work and leaves the queue usable", async () => {
  const data = "A".repeat(Math.ceil(MAX_PROVIDER_IMAGE_BYTES / 3) * 4 + 260);
  await expect(materializeProviderImage({ data, mimeType: "image/png" })).rejects.toThrow(
    "exceeds",
  );
  const omitted = await renderProviderImageOutputAsAssistantMarkdown(
    { data, mimeType: "image/png" },
    { materialize: materializeProviderImage },
  );
  expect(omitted).toEqual({
    type: "assistant_message",
    text: "Image output was omitted because it was not available as a file path or URL.",
  });
  const image = await materializeProviderImage({ data: "YWJjMTIz", mimeType: "image/png" });
  expect(readFileSync(image.path).toString()).toBe("abc123");
});

test("simultaneous requests for the same content share the published file", async () => {
  const image = {
    data: Buffer.from("concurrent dedupe fixture").toString("base64"),
    mimeType: "image/png",
  };
  const results = await Promise.all([
    materializeProviderImage(image),
    materializeProviderImage(image),
  ]);
  expect(results[0]).toEqual(results[1]);
  expect(readFileSync(results[0].path).toString()).toBe("concurrent dedupe fixture");
});

test("a small image finishes before an earlier distinct 64 MiB image", async () => {
  const largeData = Buffer.alloc(64 * 1024 * 1024, 42).toString("base64");
  const smallData = Buffer.from("live image during large replay").toString("base64");
  const completionOrder: string[] = [];
  const large = materializeProviderImage({ data: largeData, mimeType: "image/png" }).then(
    (image) => {
      completionOrder.push("large");
      return image;
    },
  );
  const small = materializeProviderImage({ data: smallData, mimeType: "image/png" }).then(
    (image) => {
      completionOrder.push("small");
      return image;
    },
  );
  const images = await Promise.all([large, small]);
  for (const image of images) rmSync(image.path, { force: true });
  expect(completionOrder).toEqual(["small", "large"]);
});

test("publishing small distinct images stays within eight event-loop turns per image", async () => {
  const count = 20;
  const materializing = new AsyncLocalStorage<boolean>();
  let turn = 0;
  let lastActiveTurn = -1;
  let activeTurns = 0;
  const hook = createHook({
    before() {
      // A spinning immediate can tick many times while a filesystem worker is
      // still running. Count only turns that advance the materializations.
      if (materializing.getStore() && turn !== lastActiveTurn) {
        lastActiveTurn = turn;
        activeTurns++;
      }
    },
  });
  let probe = setImmediate(function tick() {
    turn++;
    probe = setImmediate(tick);
  });
  const images: string[] = [];
  hook.enable();
  try {
    await materializing.run(true, async () => {
      for (let index = 0; index < count; index++) {
        const data = Buffer.from(`small attachment ${index}`).toString("base64");
        const image = await materializeProviderImage({ data, mimeType: "image/png" });
        images.push(image.path);
      }
    });
  } finally {
    hook.disable();
    clearImmediate(probe);
    for (const image of images) rmSync(image, { force: true });
  }
  expect(activeTurns).toBeLessThanOrEqual(8 * count);
});

test("six concurrent 8 MiB images share the main-thread CPU budget", async () => {
  const inputs = Array.from({ length: 6 }, (_, index) => ({
    data: Buffer.alloc(8 * 1024 * 1024, index + 1).toString("base64"),
    mimeType: "image/png",
  }));
  const threadCpuMs = () => {
    const { user, system } = process.threadCpuUsage();
    return (user + system) / 1000;
  };
  let previous = threadCpuMs();
  let longest = 0;
  const probe = setInterval(() => {
    const now = threadCpuMs();
    longest = Math.max(longest, now - previous);
    previous = now;
  }, 1);
  try {
    const images = await Promise.all(inputs.map(materializeProviderImage));
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (const image of images) rmSync(image.path, { force: true });
    expect(longest).toBeLessThan(50);
  } finally {
    clearInterval(probe);
  }
});

test("a busy event loop does not spend the image decode budget", async () => {
  const count = 8;
  const materializing = new AsyncLocalStorage<boolean>();
  let decodeYields = 0;
  const hook = createHook({
    init(_id, type) {
      // Count decode budget refills. Waiting for the filesystem can take
      // any number of event-loop turns without scheduling a refill.
      if (type === "Immediate" && materializing.getStore()) decodeYields++;
    },
  });
  let busyTurns = 0;
  let probe = setImmediate(function tick() {
    busyTurns++;
    // Simulate unrelated work that exceeds a 10 ms decode slice.
    const end = performance.now() + 20;
    while (performance.now() < end) {
      // Keep this event-loop turn busy.
    }
    probe = setImmediate(tick);
  });
  const paths: string[] = [];
  hook.enable();
  try {
    for (let index = 0; index < count; index++) {
      const data = Buffer.from(`attachment on a busy loop ${index}`).toString("base64");
      const image = await materializing.run(true, () =>
        materializeProviderImage({ data, mimeType: "image/png" }),
      );
      paths.push(image.path);
    }
  } finally {
    hook.disable();
    clearImmediate(probe);
    for (const image of paths) rmSync(image, { force: true });
  }
  expect(busyTurns).toBeGreaterThan(0);
  // A prior materialization can leave the shared budget nearly depleted.
  expect(decodeYields).toBeLessThanOrEqual(1);
});

test("derives a deterministic messageId from toolCallId and imageIndex", async () => {
  const first = await renderProviderImageOutputAsAssistantMarkdown(
    { path: "/tmp/shots/tool-output.png" },
    { toolCallId: "call-123", imageIndex: 0 },
  );
  const second = await renderProviderImageOutputAsAssistantMarkdown(
    { path: "/tmp/shots/tool-output-2.png" },
    { toolCallId: "call-123", imageIndex: 1 },
  );
  const sameAgain = await renderProviderImageOutputAsAssistantMarkdown(
    { path: "/tmp/shots/tool-output.png" },
    { toolCallId: "call-123", imageIndex: 0 },
  );

  expect(first).toEqual({
    type: "assistant_message",
    messageId: "tool-image:call-123:0",
    text: "\n\n![Image](file:///tmp/shots/tool-output.png)\n\n",
  });
  expect(second).toEqual({
    type: "assistant_message",
    messageId: "tool-image:call-123:1",
    text: "\n\n![Image](file:///tmp/shots/tool-output-2.png)\n\n",
  });
  expect(sameAgain).toEqual(first);
});

describe("materializeToolCallImages and raster MIME alignment", () => {
  test.each([
    ["image/png", ".png"],
    ["image/jpeg", ".jpg"],
    ["image/webp", ".webp"],
    ["image/gif", ".gif"],
    ["image/bmp", ".bmp"],
    ["image/tiff", ".tiff"],
    ["image/avif", ".avif"],
    ["image/heic", ".heic"],
    ["image/heif", ".heif"],
    ["image/x-icon", ".ico"],
    ["image/vnd.microsoft.icon", ".ico"],
  ])("materializes %s with extension %s", async (mimeType, expectedExt) => {
    const result = await materializeProviderImage({
      data: Buffer.from(`fixture-${mimeType}`).toString("base64"),
      mimeType,
    });
    expect(path.extname(result.path)).toBe(expectedExt);
    expect(existsSync(result.path)).toBe(true);
  });

  test("keeps materializeProviderImage compatible with SVG prompt hints while rejecting SVG in materializeToolCallImages", async () => {
    const svgBase64 = Buffer.from("<svg></svg>").toString("base64");
    // Text-only Pi prompts call materializeProviderImage for user-supplied SVGs.
    const promptHint = await materializeProviderImage({
      data: svgBase64,
      mimeType: "image/svg+xml",
    });
    expect(existsSync(promptHint.path)).toBe(true);

    const toolImages = await materializeToolCallImages(
      [
        { type: "inline", data: svgBase64, mimeType: "image/svg+xml" },
        {
          type: "inline",
          data: `data:image/svg+xml;base64,${svgBase64}`,
          mimeType: "image/png",
        },
      ],
      { materialize: materializeProviderImage },
    );
    expect(toolImages).toEqual([]);
  });

  test("parses inline data URIs once (case-insensitively) so wire mimeType matches materialized file extension", async () => {
    const payload = Buffer.from("inline-webp-from-data-uri").toString("base64");
    const upperPayload = Buffer.from("inline-gif-from-upper-data-uri").toString("base64");
    const resolved = await materializeToolCallImages(
      [
        {
          type: "inline",
          data: `data:image/webp;base64,${payload}`,
          mimeType: "image/png",
          alt: "Data URI",
        },
        {
          type: "inline",
          data: `DATA:IMAGE/GIF;BASE64,${upperPayload}`,
          mimeType: "image/png",
          alt: "Upper Data URI",
        },
        {
          type: "inline",
          data: "data:image/png,not-base64",
          mimeType: "image/png",
        },
      ],
      { materialize: materializeProviderImage },
    );
    expect(resolved).toHaveLength(2);
    expect(resolved[0]).toMatchObject({
      mimeType: "image/webp",
      alt: "Data URI",
    });
    expect(path.extname(resolved[0]!.source)).toBe(".webp");
    expect(readFileSync(resolved[0]!.source).toString()).toBe("inline-webp-from-data-uri");
    expect(resolved[1]).toMatchObject({
      mimeType: "image/gif",
      alt: "Upper Data URI",
    });
    expect(path.extname(resolved[1]!.source)).toBe(".gif");
    expect(readFileSync(resolved[1]!.source).toString()).toBe("inline-gif-from-upper-data-uri");
  });

  test("validates safe host paths and https URLs while rejecting unsafe schemes and SVG", async () => {
    expect(sanitizeToolCallImagePath("/workspace/screenshot.avif")).toBe(
      "/workspace/screenshot.avif",
    );
    expect(sanitizeToolCallImagePath("C:\\Users\\me\\shot.heic")).toBe("C:\\Users\\me\\shot.heic");
    expect(sanitizeToolCallImagePath("file:///tmp/photo.bmp?v=1#top")).toBe("/tmp/photo.bmp");
    expect(sanitizeToolCallImageUrl("https://cdn.example.com/chart.webp?w=640")).toBe(
      "https://cdn.example.com/chart.webp?w=640",
    );

    for (const unsafePath of [
      "",
      "   ",
      "http://example.com/a.png",
      "https://example.com/a.png",
      "data:image/png;base64,YWJj",
      "blob:https://example.com/123",
      "javascript:alert(1)",
      "/workspace/icon.svg",
      "/workspace/icon.SVG?v=1",
      "file:///workspace/icon%2esvg",
      "file:///workspace/dir%231/icon.svg",
      "\\\\.\\pipe\\foo",
      "file:/tmp/a.png",
    ]) {
      expect(sanitizeToolCallImagePath(unsafePath)).toBeNull();
    }

    for (const unsafeUrl of [
      "",
      "http://example.com/a.png",
      "data:image/png;base64,YWJj",
      "blob:https://example.com/123",
      "javascript:alert(1)",
      "file:///tmp/a.png",
      "https://example.com/icon.svg",
      "https://example.com/icon.svg?v=2#frag",
      "https://example.com/icon%2esvg",
      "https://example.com/dir%231/icon.svg",
      "not-a-url",
    ]) {
      expect(sanitizeToolCallImageUrl(unsafeUrl)).toBeNull();
    }

    // Prototype property names must fall back to .bin in materializeProviderImage, never a function string.
    const unknownMimeResult = await materializeProviderImage({
      data: Buffer.from("unknown-mime-bytes").toString("base64"),
      mimeType: "toString",
    });
    expect(path.extname(unknownMimeResult.path)).toBe(".bin");

    const errors: unknown[] = [];
    const resolved = await materializeToolCallImages(
      [
        { type: "path", path: "/workspace/a.png", mimeType: "image/png", alt: "Local" },
        { type: "path", path: "/workspace/icon.svg" },
        { type: "path", path: "/workspace/spoof.png", mimeType: "image/svg+xml" },
        { type: "path", path: "http://example.com/bad.png" },
        { type: "url", url: "https://example.com/b.webp", alt: "Remote" },
        { type: "url", url: "http://example.com/cleartext.png" },
        { type: "url", url: "data:image/png;base64,YWJj" },
        { type: "url", url: "blob:https://example.com/id" },
        { type: "url", url: "javascript:alert(1)" },
        { type: "url", url: "https://example.com/logo.svg" },
        {
          type: "inline",
          data: Buffer.from("inline-avif-bytes").toString("base64"),
          mimeType: "image/avif",
          alt: "Inline",
        },
        {
          type: "inline",
          data: Buffer.from("<svg/>").toString("base64"),
          mimeType: "image/svg+xml",
        },
        {
          type: "inline",
          data: Buffer.from("jp2-unsupported-bytes").toString("base64"),
          mimeType: "image/jp2",
        },
        {
          type: "inline",
          data: Buffer.from("not-an-image").toString("base64"),
          mimeType: "text/html",
        },
      ],
      {
        materialize: materializeProviderImage,
        onError: (error) => errors.push(error),
      },
    );

    expect(errors).toEqual([]);
    expect(resolved).toHaveLength(3);
    expect(resolved[0]).toEqual({
      source: "/workspace/a.png",
      mimeType: "image/png",
      alt: "Local",
    });
    expect(resolved[1]).toEqual({
      source: "https://example.com/b.webp",
      alt: "Remote",
    });
    expect(resolved[2]).toMatchObject({
      mimeType: "image/avif",
      alt: "Inline",
    });
    expect(path.extname(resolved[2]!.source)).toBe(".avif");
    expect(existsSync(resolved[2]!.source)).toBe(true);
  });

  test("resolveToolCallImages stays synchronous for path/url/empty arrays and defers only for inline entries", async () => {
    useTempPaseoHome();

    expect(resolveToolCallImages([])).toEqual({ status: "ready", images: [] });
    expect(
      resolveToolCallImages([
        { type: "path", path: "/workspace/a.png", mimeType: "image/png" },
        { type: "path", path: "/workspace/spoof.png", mimeType: "text/plain" },
        { type: "path", path: "/workspace/a\\.svg" },
        { type: "url", url: "https://example.com/b.webp" },
        { type: "url", url: "https://example.com/report.html", mimeType: "text/html" },
        { type: "url", url: "https://example.com/a%5c.svg" },
        { type: "url", url: "http://insecure.example.com/c.png" },
      ]),
    ).toEqual({
      status: "ready",
      images: [
        { source: "/workspace/a.png", mimeType: "image/png" },
        { source: "https://example.com/b.webp" },
      ],
    });

    const deferred = resolveToolCallImages(
      [
        {
          type: "inline",
          data: Buffer.from("deferred-png").toString("base64"),
          mimeType: "image/png",
        },
      ],
      { materialize: materializeProviderImage },
    );
    expect(deferred.status).toBe("deferred");
    if (deferred.status !== "deferred") throw new Error("expected deferred");
    const images = await deferred.resolve();
    expect(images).toHaveLength(1);
    expect(path.extname(images[0]!.source)).toBe(".png");
  });

  test("preserves exact payload bytes with Unicode headers and rejects plain-text data URIs containing ;base64, after the comma", async () => {
    useTempPaseoHome();

    const payload = Buffer.from("unicode-header-payload").toString("base64");
    const headerWithTurkishI = `DATA:image/png;name=${"\u0130".repeat(200)};BASE64,${payload}`;

    const direct = await materializeProviderImage({
      data: headerWithTurkishI,
      mimeType: null,
    });
    expect(path.extname(direct.path)).toBe(".png");
    expect(readFileSync(direct.path, "utf8")).toBe("unicode-header-payload");

    const resolved = await materializeToolCallImages(
      [
        {
          type: "inline",
          data: headerWithTurkishI,
          mimeType: "image/png",
        },
        {
          type: "inline",
          data: "data:image/png;name=preview.png,plain text;base64,YWJj",
          mimeType: "image/png",
        },
      ],
      { materialize: materializeProviderImage },
    );
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.mimeType).toBe("image/png");
    expect(readFileSync(resolved[0]!.source, "utf8")).toBe("unicode-header-payload");
  });
});
