import { describe, expect, it } from "vitest";
import { runPluginClientBundle, type PluginClientRuntime } from "./evaluate";
import { containUncaughtPluginErrors } from "./uncaught-errors";

type GlobalHandler = (error: unknown, isFatal?: boolean) => void;

const runtime = {} as PluginClientRuntime;

/** The React Native `ErrorUtils` global: one replaceable handler for uncaught errors. */
function createErrorUtils() {
  const received: Array<{ error: unknown; isFatal: boolean | undefined }> = [];
  let handler: GlobalHandler = (error, isFatal) => received.push({ error, isFatal });
  return {
    received,
    getGlobalHandler: () => handler,
    setGlobalHandler: (next: GlobalHandler) => {
      handler = next;
    },
    /** What React Native does with an error thrown out of a timer, press handler, or microtask. */
    reportFatal(run: () => void) {
      try {
        run();
      } catch (error) {
        handler(error, true);
      }
    },
  };
}

function createReports() {
  const reports: Array<{ plugin: string; error: unknown }> = [];
  return { reports, report: (plugin: string, error: unknown) => reports.push({ plugin, error }) };
}

/** A client bundle whose entry exposes `handlers` built from `body` to the test. */
function evaluateHandlers(
  installation: { serverId: string; pluginId: string },
  body: string,
): Record<string, () => void> {
  const source = `(function(require) {
    const module = { exports: {} };
    module.exports.default = function(plugin) {
      globalThis.__pluginHandlers = (function() { ${body} })();
      return function() {};
    };
    return module.exports;
  })`;
  runPluginClientBundle(installation, source, runtime);
  const handlers = Reflect.get(globalThis, "__pluginHandlers") as Record<string, () => void>;
  Reflect.deleteProperty(globalThis, "__pluginHandlers");
  return handlers;
}

function errorWithStack(stack: string): Error {
  const error = new Error(stack.split("\n")[0]);
  error.stack = stack;
  return error;
}

const demo = { serverId: "srv_local", pluginId: "demo" };

function stackOf(run: () => void): string {
  try {
    run();
  } catch (error) {
    return String((error as Error).stack);
  }
  throw new Error("expected a throw");
}

describe("plugin source URLs", () => {
  it("name the installation in the stack frames of plugin code", () => {
    const handlers = evaluateHandlers(
      demo,
      `return { boom: function pluginBoom() { throw new Error("plugin failed"); } };`,
    );
    expect(stackOf(handlers.boom)).toMatch(
      /at pluginBoom \(paseo-plugin:\/\/srv_local\/demo\/index\.client\.js:\d+:\d+\)/,
    );
  });

  it("name code the plugin compiles with new Function", () => {
    const handlers = evaluateHandlers(
      demo,
      `return { inner: new Function("throw new Error('inner failed');") };`,
    );
    expect(stackOf(handlers.inner)).toMatch(
      /^ {4}at (eval|anonymous) \(paseo-plugin:\/\/srv_local\/demo\/function\.js:\d+:\d+\)$/m,
    );
  });

  it("percent-encode installation names so each stays one URL", () => {
    const handlers = evaluateHandlers(
      { serverId: "srv (a):b", pluginId: "x/y\n//# sourceURL=evil" },
      `return { boom: function pluginBoom() { throw new Error("plugin failed"); } };`,
    );
    expect(stackOf(handlers.boom)).toContain(
      "paseo-plugin://srv%20%28a%29%3Ab/x%2Fy%0A%2F%2F%23%20sourceURL%3Devil/index.client.js:",
    );
  });
});

describe("containUncaughtPluginErrors", () => {
  it("keeps a fatal error thrown by plugin code from reaching the previous handler", () => {
    const errorUtils = createErrorUtils();
    const { reports, report } = createReports();
    containUncaughtPluginErrors(errorUtils, report);
    const handlers = evaluateHandlers(
      demo,
      `return {
        press: function onPress() { throw new Error("press failed"); },
        timer: function onTimer() { JSON.parse("{not json"); },
      };`,
    );

    errorUtils.reportFatal(handlers.press);
    errorUtils.reportFatal(handlers.timer);

    expect(errorUtils.received).toEqual([]);
    expect(reports.map(({ plugin }) => plugin)).toEqual(["srv_local/demo", "srv_local/demo"]);
    expect(reports.map(({ error }) => (error as Error).message)).toEqual([
      "press failed",
      expect.stringContaining("JSON"),
    ]);
  });

  it("passes errors without a plugin frame to the previous handler unchanged", () => {
    const errorUtils = createErrorUtils();
    const { reports, report } = createReports();
    containUncaughtPluginErrors(errorUtils, report);
    const hostError = new Error("host failed");

    errorUtils.reportFatal(() => {
      throw hostError;
    });
    errorUtils.getGlobalHandler()("not an error", false);

    expect(errorUtils.received).toEqual([
      { error: hostError, isFatal: true },
      { error: "not an error", isFatal: false },
    ]);
    expect(reports).toEqual([]);
  });

  // Stacks captured on the iOS 27.2 simulator (Hermes) from the QA plugin in the pull request.
  const HOST_FRAME =
    "    at _performTransitionSideEffects (http://127.0.0.1:8113/packages/app/index.ts.bundle//&platform=ios&dev=true:61087:20)";

  it("attributes Hermes frames of plugin code and of code a plugin tags itself", () => {
    const errorUtils = createErrorUtils();
    const { reports, report } = createReports();
    containUncaughtPluginErrors(errorUtils, report);

    for (const stack of [
      [
        "Error: timer",
        "    at anonymous (paseo-plugin://srv_RDy5H9w4QGF9/crash-qa/index.client.js:8:90)",
      ],
      [
        "Error: inner only",
        "    at anonymous (paseo-plugin://srv_RDy5H9w4QGF9/crash-qa/function.js:1:38)",
        "    at anonymous (paseo-plugin://srv_RDy5H9w4QGF9/crash-qa/index.client.js:7:1239)",
        HOST_FRAME,
      ],
      [
        "SyntaxError: JSON Parse error: Unexpected character: b",
        "    at parse (native)",
        "    at anonymous (paseo-plugin://srv_RDy5H9w4QGF9/crash-qa/index.client.js:8:169)",
        HOST_FRAME,
      ],
      [
        "Error: inner tagged",
        "    at anonymous (paseo-plugin://crash-qa/inner.js:1:38)",
        HOST_FRAME,
      ],
    ]) {
      errorUtils.getGlobalHandler()(errorWithStack(stack.join("\n")), true);
    }

    expect(errorUtils.received).toEqual([]);
    expect(reports.map(({ plugin }) => plugin)).toEqual([
      "srv_RDy5H9w4QGF9/crash-qa",
      "srv_RDy5H9w4QGF9/crash-qa",
      "srv_RDy5H9w4QGF9/crash-qa",
      "crash-qa",
    ]);
  });

  it("passes through Hermes code that has no plugin source URL", () => {
    const errorUtils = createErrorUtils();
    containUncaughtPluginErrors(errorUtils, createReports().report);
    // Hermes prints an empty source for code evaluated without a source URL.
    const untagged = errorWithStack(
      [
        "Error: inner only",
        "    at anonymous (:1:38)",
        "    at anonymous (:6:1239)",
        HOST_FRAME,
      ].join("\n"),
    );

    errorUtils.getGlobalHandler()(untagged, true);

    expect(errorUtils.received).toEqual([{ error: untagged, isFatal: true }]);
  });

  it("wraps the global handler once", () => {
    const errorUtils = createErrorUtils();
    const { reports, report } = createReports();
    containUncaughtPluginErrors(errorUtils, report);
    const installed = errorUtils.getGlobalHandler();

    containUncaughtPluginErrors(errorUtils, report);

    expect(errorUtils.getGlobalHandler()).toBe(installed);
    const handlers = evaluateHandlers(demo, `return { press() { throw new Error("once"); } };`);
    errorUtils.reportFatal(handlers.press);
    expect(reports).toHaveLength(1);
  });

  it("does nothing where React Native has no global error handler", () => {
    expect(() => containUncaughtPluginErrors(undefined)).not.toThrow();
  });
});
