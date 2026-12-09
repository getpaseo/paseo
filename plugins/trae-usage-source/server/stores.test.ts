import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTraeLogin, resolveTraeHome } from "./stores.js";

describe("trae login store reader", () => {
  let homeDir: string;
  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "trae-home-"));
  });
  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
  });
  function writeAuth(value: unknown) {
    writeFileSync(join(homeDir, "auth.json"), JSON.stringify(value));
  }

  it("maps every field from a valid auth.json", async () => {
    writeAuth({
      trae: {
        access_token: "fixture-access-token",
        user_id: 269915904,
        user_name: "hachi",
        expires_at: "2026-12-22T01:56:15.619Z",
        tenant: { tenant_name: "北京小米移动软件有限公司" },
        endpoints: { account_api_host: "https://console.enterprise.trae.cn" },
      },
    });

    await expect(readTraeLogin(homeDir)).resolves.toEqual({
      accessToken: "fixture-access-token",
      expiresAt: "2026-12-22T01:56:15.619Z",
      userId: "269915904",
      userName: "hachi",
      tenantName: "北京小米移动软件有限公司",
      accountApiHost: "https://console.enterprise.trae.cn",
    });
  });

  it("returns null when auth.json is missing", async () => {
    await expect(readTraeLogin(homeDir)).resolves.toBeNull();
  });

  it("returns null when auth.json is malformed JSON", async () => {
    writeFileSync(join(homeDir, "auth.json"), "{ not json");
    await expect(readTraeLogin(homeDir)).resolves.toBeNull();
  });

  it("returns null when the trae block is missing access_token", async () => {
    writeAuth({
      trae: {
        user_id: 269915904,
        endpoints: { account_api_host: "https://console.enterprise.trae.cn" },
      },
    });
    await expect(readTraeLogin(homeDir)).resolves.toBeNull();
  });

  it("returns null when the trae block is missing user_id", async () => {
    writeAuth({
      trae: {
        access_token: "fixture-access-token",
        endpoints: { account_api_host: "https://console.enterprise.trae.cn" },
      },
    });
    await expect(readTraeLogin(homeDir)).resolves.toBeNull();
  });

  it("returns null when endpoints.account_api_host is missing", async () => {
    writeAuth({
      trae: { access_token: "fixture-access-token", user_id: 269915904 },
    });
    await expect(readTraeLogin(homeDir)).resolves.toBeNull();
  });

  it("maps expiresAt to null when expires_at is absent", async () => {
    writeAuth({
      trae: {
        access_token: "fixture-access-token",
        user_id: 269915904,
        endpoints: { account_api_host: "https://console.enterprise.trae.cn" },
      },
    });

    await expect(readTraeLogin(homeDir)).resolves.toEqual({
      accessToken: "fixture-access-token",
      expiresAt: null,
      userId: "269915904",
      accountApiHost: "https://console.enterprise.trae.cn",
    });
  });

  it("resolveTraeHome honors TRAECLI_HOME", () => {
    expect(resolveTraeHome({ TRAECLI_HOME: "/custom/trae/home" })).toBe("/custom/trae/home");
  });

  it("resolveTraeHome defaults to ~/.trae/cli", () => {
    expect(resolveTraeHome({})).toBe(join(homedir(), ".trae", "cli"));
  });
});
