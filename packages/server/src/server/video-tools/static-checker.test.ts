import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { checkVideoSceneStatic, isPathInside } from "./static-checker.js";

const tempDirs: string[] = [];

function workspace(): string {
  const directory = mkdtempSync(join(tmpdir(), "paseo-static-check-"));
  tempDirs.push(directory);
  return directory;
}

function writeFile(root: string, relativePath: string, contents = "x"): string {
  const target = join(root, relativePath);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, contents);
  return target;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("checkVideoSceneStatic", () => {
  test("passes a scene whose assets and stylesheet urls all exist locally", async () => {
    const root = workspace();
    writeFile(
      root,
      "scene.html",
      sceneHtml(
        `<meta name="paseo-video-duration" content="4000"><link rel="stylesheet" href="scene.css">`,
        `<img src="assets/logo.png">`,
      ),
    );
    writeFile(root, "scene.css", `.bg { background: url("assets/bg.png"); }`);
    writeFile(root, "assets/logo.png");
    writeFile(root, "assets/bg.png");

    const result = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.html"),
      callerCwd: root,
    });

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.durationMs).toBe(4000);
    expect(result.assets.sort()).toEqual(
      [join(root, "assets/bg.png"), join(root, "assets/logo.png"), join(root, "scene.css")].sort(),
    );
  });

  test("reports a missing local asset", async () => {
    const root = workspace();
    writeFile(root, "scene.html", sceneHtml("", `<script src="missing.js"></script>`));

    const result = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.html"),
      callerCwd: root,
    });

    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      {
        code: "missing_local_asset",
        message: expect.stringContaining("missing.js does not exist"),
        path: join(root, "missing.js"),
      },
    ]);
  });

  test("checks every local reference family", async () => {
    const root = workspace();
    writeFile(
      root,
      "scene.html",
      `<html><body>
        <img src="a.png">
        <video src="b.mp4" poster="c.png"></video>
        <audio src="d.mp3"></audio>
        <source src="e.webm">
        <link rel="stylesheet" href="styles/main.css">
        <img srcset="f.png 1x, g.png 2x">
      </body></html>`,
    );
    writeFile(root, "styles/main.css", `.a { background: url(../styles/font.png); }`);

    const result = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.html"),
      callerCwd: root,
    });
    const missing = result.errors.map((issue) => issue.path).sort();
    expect(missing).toEqual(
      [
        join(root, "a.png"),
        join(root, "b.mp4"),
        join(root, "c.png"),
        join(root, "d.mp3"),
        join(root, "e.webm"),
        join(root, "f.png"),
        join(root, "g.png"),
        join(root, "styles/font.png"),
      ].sort(),
    );
  });

  test("checks @font-face and @import urls in linked stylesheets", async () => {
    const root = workspace();
    writeFile(root, "scene.html", sceneHtml(`<link rel="stylesheet" href="styles/main.css">`));
    writeFile(
      root,
      "styles/main.css",
      `@import "theme.css";
       @font-face { font-family: Display; src: url("fonts/display.woff2") format("woff2"); }`,
    );
    writeFile(root, "styles/theme.css", `body { color: black; }`);
    writeFile(root, "styles/fonts/display.woff2");

    const result = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.html"),
      callerCwd: root,
    });
    expect(result.ok).toBe(true);
    expect(result.assets).toContain(join(root, "styles/fonts/display.woff2"));
  });

  test("warns on external and protocol-relative references instead of fetching them", async () => {
    const root = workspace();
    writeFile(
      root,
      "scene.html",
      sceneHtml(
        "",
        `<img src="https://cdn.example.com/logo.png"><img src="//cdn.example.com/x.png">`,
      ),
    );

    const result = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.html"),
      callerCwd: root,
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([
      {
        code: "external_reference",
        message: expect.stringContaining("cdn.example.com/logo.png"),
        path: join(root, "scene.html"),
      },
      {
        code: "external_reference",
        message: expect.stringContaining("cdn.example.com/x.png"),
        path: join(root, "scene.html"),
      },
    ]);
  });

  test("flags an asset that resolves outside the caller workspace", async () => {
    const root = workspace();
    const outside = workspace();
    writeFile(outside, "secret.png");
    symlinkSync(outside, join(root, "escape"));
    writeFile(root, "scene.html", sceneHtml("", `<img src="escape/secret.png">`));

    const result = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.html"),
      callerCwd: root,
    });

    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      {
        code: "path_outside_workspace",
        message: expect.stringContaining("outside the caller workspace"),
        path: join(root, "escape", "secret.png"),
      },
    ]);
  });

  test("compares the declared duration against the caller's expectation", async () => {
    const root = workspace();
    writeFile(root, "scene.html", sceneHtml(`<meta name="paseo-video-duration" content="5000">`));

    const mismatch = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.html"),
      callerCwd: root,
      expectedDurationMs: 4000,
    });
    expect(mismatch.errors).toEqual([
      {
        code: "duration_mismatch",
        message: "Scene declares 5000ms but the caller expected 4000ms.",
      },
    ]);

    const match = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.html"),
      callerCwd: root,
      expectedDurationMs: 5000,
    });
    expect(match.ok).toBe(true);
  });

  test("infers a duration from a static setDuration call when the meta tag is absent", async () => {
    const root = workspace();
    writeFile(
      root,
      "scene.html",
      `<html><body><script>window.__PASEO_VIDEO__.setDuration(2750);</script></body></html>`,
    );

    const result = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.html"),
      callerCwd: root,
    });
    expect(result.durationMs).toBe(2750);
  });

  test("warns when the expected duration cannot be verified", async () => {
    const root = workspace();
    writeFile(root, "scene.html", "<html><body>no hints</body></html>");

    const result = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.html"),
      callerCwd: root,
      expectedDurationMs: 3000,
    });
    expect(result.ok).toBe(true);
    expect(result.warnings.map((issue) => issue.code)).toContain("duration_hint_missing");
  });

  test("reports an invalid duration hint", async () => {
    const root = workspace();
    writeFile(
      root,
      "scene.html",
      `<html><head><meta name="paseo-video-duration" content="four seconds"></head></html>`,
    );

    const result = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.html"),
      callerCwd: root,
    });
    expect(result.durationMs).toBeNull();
    expect(result.errors[0].code).toBe("duration_invalid");
  });

  test("warns about nondeterministic and network-dependent scene code", async () => {
    const root = workspace();
    writeFile(
      root,
      "scene.html",
      sceneHtml(
        `<link rel="stylesheet" href="theme.css">`,
        `<script>const x = Math.random(); const t = Date.now(); fetch("https://api.example.com/data");</script>`,
      ),
    );
    writeFile(
      root,
      "theme.css",
      `@media (prefers-color-scheme: dark) { body { background: black } }`,
    );

    const result = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.html"),
      callerCwd: root,
    });
    const codes = result.warnings.map((issue) => issue.code);
    expect(codes).toEqual(
      expect.arrayContaining(["math_random", "wall_clock", "prefers_color_scheme"]),
    );
  });

  test("reports a missing html file", async () => {
    const root = workspace();
    const result = await checkVideoSceneStatic({
      htmlPath: join(root, "nope.html"),
      callerCwd: root,
    });
    expect(result.ok).toBe(false);
    expect(result.errors[0].code).toBe("html_missing");
  });

  test("rejects a non-html entry file", async () => {
    const root = workspace();
    writeFile(root, "scene.txt", "html");
    const result = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.txt"),
      callerCwd: root,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.map((issue) => issue.code)).toContain("html_extension");
  });

  test("rejects absolute references instead of guessing their root", async () => {
    const root = workspace();
    writeFile(root, "scene.html", sceneHtml("", `<img src="/var/logo.png">`));
    const result = await checkVideoSceneStatic({
      htmlPath: join(root, "scene.html"),
      callerCwd: root,
    });
    expect(result.errors.map((issue) => issue.code)).toContain("absolute_reference");
  });
});

describe("isPathInside", () => {
  test("accepts the root itself and descendants", async () => {
    const root = workspace();
    await expect(isPathInside(root, root)).resolves.toBe(true);
    await expect(isPathInside(root, join(root, "a", "b.html"))).resolves.toBe(true);
  });

  test("rejects siblings and parents", async () => {
    const root = workspace();
    await expect(isPathInside(join(root, "nested"), root)).resolves.toBe(false);
    await expect(isPathInside(root, join(root, "..", "sibling"))).resolves.toBe(false);
  });

  test("resolves symlinks before comparing", async () => {
    const root = workspace();
    const outside = workspace();
    symlinkSync(outside, join(root, "link"));
    await expect(isPathInside(root, join(root, "link", "file.txt"))).resolves.toBe(false);
  });
});

function sceneHtml(head: string, body = ""): string {
  return `<html><head>${head}</head><body>${body}</body></html>`;
}
