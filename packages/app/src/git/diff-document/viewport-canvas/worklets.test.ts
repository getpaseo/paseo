import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { transformSync } from "@babel/core";
import { describe, expect, it } from "vitest";
import type * as PaintWindowModule from "./paint-window";
import type * as SceneModule from "./scene";

const APP_SOURCE = path.resolve(__dirname, "../../..");
const requireFromApp = createRequire(import.meta.url);

/**
 * Loads a module the way the app does. Its worklets copy the functions they call as they are
 * defined, so one that calls a function defined below it fails there and nowhere else.
 */
function loadCompiled<Module>(file: string): Module {
  const { code } = transformSync(readFileSync(file, "utf8"), {
    filename: file,
    configFile: false,
    babelrc: false,
    presets: [requireFromApp.resolve("@babel/preset-typescript")],
    plugins: [
      requireFromApp.resolve("react-native-worklets/plugin"),
      requireFromApp.resolve("@babel/plugin-transform-modules-commonjs"),
    ],
  })!;
  const module = { exports: {} };
  const load = (request: string) => {
    const target = request.startsWith("@/")
      ? path.join(APP_SOURCE, request.slice(2))
      : path.resolve(path.dirname(file), request);
    return loadCompiled(`${target}.ts`);
  };
  new Function("module", "exports", "require", code!)(module, module.exports, load);
  return module.exports as Module;
}

describe("viewport canvas worklets", () => {
  it("advance the paint window", () => {
    const { advancePaintWindow, openPaintWindow } = loadCompiled<typeof PaintWindowModule>(
      path.join(__dirname, "paint-window.ts"),
    );
    const view = { top: 0, viewportHeight: 100, documentHeight: 400 };
    expect(advancePaintWindow(openPaintWindow(view), view)).toEqual({
      top: 0,
      bottom: 400,
      full: true,
    });
  });

  it("paint a scene", () => {
    const { paintScene } = loadCompiled<typeof SceneModule>(path.join(__dirname, "scene.ts"));
    const pictures: string[] = [];
    paintScene(
      {
        save() {},
        restore() {},
        translate() {},
        clipRect() {},
        drawRect() {},
        drawPicture: (picture: string) => void pictures.push(picture),
      },
      {
        width: 100,
        wrapLines: false,
        files: [
          {
            path: "a.ts",
            top: 0,
            headerHeight: 30,
            bottom: 80,
            header: "header",
            chunks: [
              {
                offset: 0,
                height: 50,
                fixed: "fixed",
                code: [{ picture: "code", left: 40, width: 60 }],
              },
            ],
          },
        ],
      },
      {
        top: 0,
        height: 100,
        pixelRatio: 1,
        horizontalOffsets: {},
        activePath: null,
        headerPaint: "header fill",
        activeHeaderPaint: "active fill",
      },
    );
    expect(pictures).toEqual(["fixed", "code", "header"]);
  });
});
