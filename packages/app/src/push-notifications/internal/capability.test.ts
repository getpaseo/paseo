import { describe, expect, it } from "vitest";
import { resolveSupportsPushNotifications } from "./capability";

describe("resolveSupportsPushNotifications", () => {
  it("enables push notifications only for non-F-Droid iOS and Android builds", () => {
    expect(resolveSupportsPushNotifications("ios", false)).toBe(true);
    expect(resolveSupportsPushNotifications("android", false)).toBe(true);
    expect(resolveSupportsPushNotifications("android", true)).toBe(false);
    expect(resolveSupportsPushNotifications("ios", true)).toBe(false);
    expect(resolveSupportsPushNotifications("macos", false)).toBe(false);
    expect(resolveSupportsPushNotifications("windows", false)).toBe(false);
    expect(resolveSupportsPushNotifications("linux", false)).toBe(false);
    expect(resolveSupportsPushNotifications("web", false)).toBe(false);
  });
});
