import { describe, expect, test } from "vitest";
import { getBrowserPartition, parseBrowserPartition } from "./browser-partition.js";

const LOCAL = { kind: "local" } as const;
const host = (serverId: string) => ({ kind: "host", serverId }) as const;

describe("browser partition naming", () => {
  test("keeps the existing local and host default partition names", () => {
    expect(getBrowserPartition(LOCAL, "default")).toBe("persist:paseo-browser");
    expect(getBrowserPartition(LOCAL, "work")).toBe("persist:paseo-profile-work");
    expect(getBrowserPartition(host("srv_alpha_123"), "default")).toMatch(
      /^persist:paseo-browser-host-[0-9a-f]{16}$/,
    );
  });

  test("composes a host route with a named profile into its own deterministic partition", () => {
    const hostDefault = getBrowserPartition(host("srv_alpha_123"), "default");
    const hostWork = getBrowserPartition(host("srv_alpha_123"), "work");

    expect(hostWork).toBe(`${hostDefault}-profile-work`);
    expect(getBrowserPartition(host("srv_alpha_123"), "work")).toBe(hostWork);
    expect(getBrowserPartition(host("srv_beta_456"), "work")).not.toBe(hostWork);
    expect(getBrowserPartition(host("srv_alpha_123"), "customer")).not.toBe(hostWork);
  });

  test("rejects invalid routes and profile slugs", () => {
    expect(() => getBrowserPartition(host("  "), "default")).toThrow();
    expect(() => getBrowserPartition(LOCAL, "Work")).toThrow();
    expect(() => getBrowserPartition(host("srv"), "a--b")).toThrow();
  });

  test("parses every route and profile combination back", () => {
    const hostDefault = getBrowserPartition(host("srv"), "default");
    expect(parseBrowserPartition("persist:paseo-browser")).toEqual({
      route: "local",
      profileSlug: "default",
    });
    expect(parseBrowserPartition("persist:paseo-profile-work")).toEqual({
      route: "local",
      profileSlug: "work",
    });
    expect(parseBrowserPartition(hostDefault)).toEqual({ route: "host", profileSlug: "default" });
    expect(parseBrowserPartition(`${hostDefault}-profile-work`)).toEqual({
      route: "host",
      profileSlug: "work",
    });
    // A slug may itself look like a host suffix; the local prefix still owns it.
    expect(parseBrowserPartition("persist:paseo-profile-work-host-0123456789abcdef")).toEqual({
      route: "local",
      profileSlug: "work-host-0123456789abcdef",
    });
  });

  test("rejects partitions outside the Paseo browser namespace", () => {
    for (const partition of [
      undefined,
      42,
      "persist:foreign",
      "paseo-browser",
      "persist:paseo-profile-default",
      "persist:paseo-profile-Work",
      "persist:paseo-browser-tab-a",
      "persist:paseo-browser-host-0123456789abcde",
      "persist:paseo-browser-host-0123456789ABCDEF",
      "persist:paseo-browser-host-0123456789abcdef0",
      "persist:paseo-browser-host-0123456789abcdef-profile-",
      "persist:paseo-browser-host-0123456789abcdef-profile-default",
      "persist:paseo-browser-host-0123456789abcdef-profile-Work",
      "persist:paseo-browser-11111111-1111-4111-8111-111111111111",
    ]) {
      expect(parseBrowserPartition(partition)).toBeNull();
    }
  });
});
