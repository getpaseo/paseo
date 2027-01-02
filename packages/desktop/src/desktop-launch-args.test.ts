import { describe, expect, it } from "vitest";
import { getDesktopLaunchArgs } from "./desktop-launch-args";

describe("getDesktopLaunchArgs", () => {
  it("returns everything after the executable for a packaged app", () => {
    expect(
      getDesktopLaunchArgs({ argv: ["/usr/bin/Paseo", "daemon", "status"], isDefaultApp: false }),
    ).toEqual(["daemon", "status"]);
  });

  it("strips Electron switches before, between and after CLI arguments", () => {
    expect(
      getDesktopLaunchArgs({
        argv: [
          "/usr/bin/Paseo",
          "--no-sandbox",
          "daemon",
          "start",
          "--remote-debugging-port=9",
          "--no-sandbox",
        ],
        isDefaultApp: false,
      }),
    ).toEqual(["daemon", "start"]);
  });

  it("keeps Electron-like values after the -- terminator", () => {
    expect(
      getDesktopLaunchArgs({
        argv: [
          "/usr/bin/Paseo",
          "--no-sandbox",
          "terminal",
          "send-keys",
          "--",
          "--disable-gpu",
          "Enter",
        ],
        isDefaultApp: false,
      }),
    ).toEqual(["terminal", "send-keys", "--", "--disable-gpu", "Enter"]);
  });

  it("skips the development entrypoint and the switches before it", () => {
    expect(
      getDesktopLaunchArgs({
        argv: [
          "/usr/bin/electron",
          "--inspect=0",
          "/checkout/packages/desktop",
          "daemon",
          "status",
        ],
        isDefaultApp: true,
      }),
    ).toEqual(["daemon", "status"]);
  });

  it("treats --app=<path> as the development entrypoint", () => {
    expect(
      getDesktopLaunchArgs({
        argv: ["/usr/bin/electron", "--app=/checkout/packages/desktop", "daemon", "status"],
        isDefaultApp: true,
      }),
    ).toEqual(["daemon", "status"]);
  });

  it("strips the NSIS --updated relaunch flag unless passed after --", () => {
    expect(
      getDesktopLaunchArgs({
        argv: ["C:\\Users\\user\\AppData\\Local\\Programs\\Paseo\\Paseo.exe", "--updated"],
        isDefaultApp: false,
      }),
    ).toEqual([]);
    expect(
      getDesktopLaunchArgs({
        argv: ["/usr/bin/Paseo", "terminal", "send-keys", "--", "--updated"],
        isDefaultApp: false,
      }),
    ).toEqual(["terminal", "send-keys", "--", "--updated"]);
  });
});
