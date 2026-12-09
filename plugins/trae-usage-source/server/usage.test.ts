import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discover } from "./usage.js";

describe("trae usage source discovery", () => {
  let homeDir: string;
  let originalTraeHome: string | undefined;
  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "trae-home-"));
    originalTraeHome = process.env.TRAECLI_HOME;
    delete process.env.TRAECLI_HOME;
  });
  afterEach(() => {
    if (originalTraeHome === undefined) delete process.env.TRAECLI_HOME;
    else process.env.TRAECLI_HOME = originalTraeHome;
    rmSync(homeDir, { recursive: true, force: true });
  });

  function writeAuth(value: unknown) {
    writeFileSync(join(homeDir, "auth.json"), JSON.stringify(value));
  }

  function fullAuth(): { trae: Record<string, unknown> } {
    return {
      trae: {
        access_token: "fixture-access-token",
        user_id: 269915904,
        user_name: "hachi",
        expires_at: "2026-12-22T01:56:15.619Z",
        tenant: { tenant_name: "北京小米移动软件有限公司" },
        endpoints: { account_api_host: "https://console.enterprise.trae.cn" },
      },
    };
  }

  function expectedAccount() {
    return {
      key: "trae-269915904",
      label: "hachi (北京小米移动软件有限公司)",
      harness: "Trae",
      provider: "traecli",
      input: { store: "file", locator: homeDir },
    };
  }

  it("global scope finds the account in TRAECLI_HOME", async () => {
    writeAuth(fullAuth());
    process.env.TRAECLI_HOME = homeDir;

    expect(await discover({ kind: "global" })).toEqual([expectedAccount()]);
  });

  it("session scope for traecli finds the account in env.TRAECLI_HOME", async () => {
    writeAuth(fullAuth());

    expect(
      await discover({ kind: "session", provider: "traecli", env: { TRAECLI_HOME: homeDir } }),
    ).toEqual([expectedAccount()]);
  });

  it("session scope for other providers returns no accounts", async () => {
    writeAuth(fullAuth());

    expect(
      await discover({ kind: "session", provider: "claude", env: { TRAECLI_HOME: homeDir } }),
    ).toEqual([]);
  });

  it("returns no accounts when the home has no auth.json", async () => {
    process.env.TRAECLI_HOME = homeDir;

    expect(await discover({ kind: "global" })).toEqual([]);
  });

  it("labels with the user name alone when the tenant is missing", async () => {
    const auth = fullAuth();
    delete auth.trae.tenant;
    writeAuth(auth);
    process.env.TRAECLI_HOME = homeDir;

    expect(await discover({ kind: "global" })).toEqual([{ ...expectedAccount(), label: "hachi" }]);
  });

  it("labels with the user id when the user name is missing", async () => {
    const auth = fullAuth();
    delete auth.trae.user_name;
    writeAuth(auth);
    process.env.TRAECLI_HOME = homeDir;

    expect(await discover({ kind: "global" })).toEqual([
      { ...expectedAccount(), label: "269915904" },
    ]);
  });
});
