import { describe, expect, test, vi } from "vitest";
import { runProviderLogin, type ProviderLoginDeps } from "./login.js";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const commandOptions = {} as Parameters<typeof runProviderLogin>[1];

function fakeDeps(options: {
  login: Record<string, unknown> | null;
  startError?: string;
  code?: string | Error;
  completion?: { loggedIn: boolean; error: string | null };
}) {
  const written: string[] = [];
  const client = {
    startProviderLogin: vi.fn(async (provider: string) => ({
      requestId: "start",
      provider,
      login: options.login,
      error: options.startError ?? null,
    })),
    completeProviderLogin: vi.fn(async (loginId: string) => ({
      requestId: "complete",
      loginId,
      ...(options.completion ?? { loggedIn: true, error: null }),
    })),
    cancelProviderLogin: vi.fn(async (loginId: string) => ({
      requestId: "cancel",
      loginId,
      canceled: true,
    })),
    close: vi.fn(async () => {}),
  };
  const readCode = vi.fn(async () => {
    if (options.code instanceof Error) throw options.code;
    return options.code ?? "";
  });
  const deps = {
    connect: async () => client,
    io: { write: (text: string) => written.push(text), readCode },
    now: () => NOW,
  } as unknown as ProviderLoginDeps;
  return { deps, client, readCode, output: () => written.join("") };
}

const pasteLogin = {
  id: "login-1",
  provider: "claude-work",
  flow: "paste_code",
  url: "https://claude.example/oauth",
  expiresAt: "2026-12-02T12:10:00.000Z",
};

describe("paseo provider login", () => {
  test("prints the URL, reads the code from stdin and sends it to the host", async () => {
    const { deps, client, readCode, output } = fakeDeps({ login: pasteLogin, code: "the-code" });

    const result = await runProviderLogin(" Claude-Work ", commandOptions, deps);

    expect(client.startProviderLogin).toHaveBeenCalledWith("claude-work");
    expect(output()).toContain("https://claude.example/oauth");
    expect(readCode).toHaveBeenCalledOnce();
    expect(client.completeProviderLogin).toHaveBeenCalledWith("login-1", {
      code: "the-code",
      timeout: 120_000,
    });
    expect(result.data).toEqual({
      provider: "claude-work",
      loggedIn: true,
      message: "claude-work is logged in on this host.",
    });
    expect(client.close).toHaveBeenCalled();
  });

  test("a device-code login shows the code and waits until the login expires", async () => {
    const { deps, client, readCode, output } = fakeDeps({
      login: { ...pasteLogin, provider: "codex", flow: "device_code", userCode: "ABCD-12345" },
    });

    await runProviderLogin("codex", commandOptions, deps);

    expect(output()).toContain("Enter this code on that page: ABCD-12345");
    expect(readCode).not.toHaveBeenCalled();
    expect(client.completeProviderLogin).toHaveBeenCalledWith("login-1", {
      timeout: 10 * 60_000 + 15_000,
    });
  });

  test("reports the host's error when the login fails", async () => {
    const { deps } = fakeDeps({
      login: pasteLogin,
      code: "bad",
      completion: { loggedIn: false, error: "The login command exited with code 1." },
    });

    await expect(runProviderLogin("claude", commandOptions, deps)).rejects.toEqual({
      code: "PROVIDER_LOGIN_FAILED",
      message: "The login command exited with code 1.",
    });
  });

  test("reports a host that cannot start the login", async () => {
    const { deps, client } = fakeDeps({
      login: null,
      startError: "Logging in a provider needs owner access to this host.",
    });

    await expect(runProviderLogin("claude", commandOptions, deps)).rejects.toMatchObject({
      message: "Logging in a provider needs owner access to this host.",
    });
    expect(client.close).toHaveBeenCalled();
  });

  test("cancels the login on the host when reading the code is cancelled", async () => {
    const cancelled = { code: "PROVIDER_LOGIN_FAILED", message: "Login cancelled" };
    const { deps, client } = fakeDeps({
      login: pasteLogin,
      code: Object.assign(new Error("Login cancelled"), cancelled),
    });

    await expect(runProviderLogin("claude", commandOptions, deps)).rejects.toMatchObject(cancelled);
    expect(client.cancelProviderLogin).toHaveBeenCalledWith("login-1");
    expect(client.completeProviderLogin).not.toHaveBeenCalled();
  });
});
