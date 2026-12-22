import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { expect, test, onTestFinished } from "vitest";
import { AuthenticationService } from "../../authentication/index.js";
import { claudeLogin } from "./claude/login.js";
import { codexLogin } from "./codex-login.js";
import { createCliLoginSource } from "./cli-login.js";

const owner = "test";
const url = "https://example.com/login?private=1";
async function fixture(kind: "claude" | "codex" | "acp", attemptMs?: number) {
  const home = await createTempDir("login-", { cleanup: "manual" });
  const host = new AuthenticationService({ attemptMs });
  onTestFinished(async () => {
    host.close();
    await removeTempDir(home);
  });
  const file = fileURLToPath(
    new URL("../../../test-utils/fake-provider-login.cjs", import.meta.url),
  );
  const definition = {
    claude: claudeLogin,
    codex: codexLogin,
    acp: { args: ["--login"], prompt: "then paste the authorization code" },
  }[kind];
  host.registerSource(
    createCliLoginSource(kind, kind, definition, async () => ({
      command: process.execPath,
      args: [file, ...(kind === "acp" ? ["acp"] : [])],
      env: { HOME: home, LOGIN_TEST_DIR: home },
    })),
  );
  const start = () => host.start({ owner, sourceId: kind, methodId: "login" });
  const current = (id: string) => host.get({ owner, id });
  const status = () => host.list()[0]?.status.status;
  const answer = async (id: string, value: string) => {
    await expect.poll(() => current(id).prompt?.secret, { timeout: 10_000 }).toBe(true);
    expect(current(id).step?.actions[0]).toMatchObject({ type: "open_url", url });
    host.input({ owner, id, promptId: current(id).prompt!.id, value });
  };
  return { home, host, start, current, status, answer };
}
test.each(["claude", "acp"] as const)(
  "%s rejects wrong input without leaking the code or link",
  async (kind) => {
    const { host, start, current, status, answer } = await fixture(kind);
    const first = start();
    await answer(first.id, "private-input");
    await expect.poll(() => current(first.id).state, { timeout: 10_000 }).toBe("failed");
    expect(JSON.stringify(current(first.id))).not.toMatch(/private-input|https:/);
    const next = start();
    await answer(next.id, "example-code");
    await expect.poll(() => current(next.id).state, { timeout: 10_000 }).toBe("succeeded");
    await expect.poll(status, { timeout: 10_000 }).toBe("connected");
    const logout = host.disconnect({ owner, sourceId: kind, revoke: false });
    if (kind === "acp") await expect(logout).rejects.toThrow("Sign out using");
    else {
      await logout;
      await expect.poll(status, { timeout: 10_000 }).toBe("sign_in_required");
    }
  },
);
test("device sign-in publishes the link and code, verifies status and disconnects", async () => {
  const { host, start, current, status } = await fixture("codex");
  const { id } = start();
  const steps: unknown[] = [];
  const release = host.observe({ owner, id, listener: (attempt) => steps.push(attempt.step) });
  await expect.poll(() => current(id).state, { timeout: 10_000 }).toBe("succeeded");
  expect(steps).toContainEqual(
    expect.objectContaining({
      actions: [
        expect.objectContaining({ url }),
        expect.objectContaining({ type: "show_code", code: "ABCD-EFGH" }),
      ],
    }),
  );
  await expect.poll(status, { timeout: 10_000 }).toBe("connected");
  await host.disconnect({ owner, sourceId: "codex", revoke: false });
  await expect.poll(status, { timeout: 10_000 }).toBe("sign_in_required");
  release();
});
test.each(["cancel", "expire", "shutdown"])("%s stops the waiting command", async (mode) => {
  const { home, host, start, current } = await fixture(
    "claude",
    mode === "expire" ? 1500 : undefined,
  );
  const { id } = start();
  await expect.poll(() => current(id).state, { timeout: 10_000 }).toBe("waiting");
  const pid = Number(await readFile(join(home, "signed-in.pid"), "utf8"));
  if (mode === "cancel") host.cancel({ owner, id });
  else if (mode === "shutdown") host.close();
  else await expect.poll(() => current(id).state, { timeout: 3000 }).toBe("expired");
  await expect
    .poll(
      () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 10_000 },
    )
    .toBe(true);
});
