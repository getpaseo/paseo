import { describe, expect, it } from "vitest";
import { createLoginShellEnv } from "./login-shell-env";

describe("login shell env without a login shell to read", () => {
  it("is ready at once on Windows and starts no shell", async () => {
    const env = { SHELL: "/does/not/exist", PATH: "C:\\Windows" };
    const logged: string[] = [];
    const log = (message: string) => logged.push(message);
    const loginShellEnv = createLoginShellEnv({
      env,
      platform: "win32",
      logger: { info: log, warn: log },
    });

    loginShellEnv.start();

    await expect(loginShellEnv.whenReady()).resolves.toBe(env);
    expect(env).toEqual({ SHELL: "/does/not/exist", PATH: "C:\\Windows" });
    expect(logged).toEqual([]);
  });

  it("is ready at once in a process that never starts a read", async () => {
    const env = { PATH: "/usr/bin" };

    await expect(createLoginShellEnv({ env }).whenReady()).resolves.toBe(env);
  });
});
