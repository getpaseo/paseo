import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  KIMI_ACCOUNTS,
  parseModelId,
  resolveSessionEnv,
} from "./accounts.js";

const HOME = homedir();
const HOME_A = join(HOME, ".kimi-code");
const HOME_B = join(HOME, ".kimi-code-b");

describe("account table", () => {
  test("A is the first/default account and B is the second home", () => {
    expect(KIMI_ACCOUNTS.map((account) => account.key)).toEqual(["a", "b"]);
    expect(KIMI_ACCOUNTS[0].home).toBe(HOME_A);
    expect(KIMI_ACCOUNTS[1].home).toBe(HOME_B);
  });
});

describe("model id parsing", () => {
  test("splits base model and account suffix", () => {
    const parsed = parseModelId("kimi-code/k3.1-pro@b");
    expect(parsed.base).toBe("kimi-code/k3.1-pro");
    expect(parsed.account.key).toBe("b");
    expect(parsed.account.home).toBe(HOME_B);
  });

  test("missing suffix resolves to default account A", () => {
    const parsed = parseModelId("kimi-code/k3");
    expect(parsed.base).toBe("kimi-code/k3");
    expect(parsed.account.key).toBe("a");
    expect(parsed.account.home).toBe(HOME_A);
  });

  test("unknown suffix falls back to default account A", () => {
    const parsed = parseModelId("kimi-code/k3@zzz");
    expect(parsed.account.key).toBe("a");
  });

  test("undefined model resolves to default account A", () => {
    expect(parseModelId(undefined).account.key).toBe("a");
  });
});

describe("session env resolution", () => {
  test("injects B home for the B account and preserves existing env", () => {
    const env = resolveSessionEnv({
      model: "kimi-code/k3.1-pro@b",
      env: { FOO: "1" },
    });
    expect(env.KIMI_CODE_HOME).toBe(HOME_B);
    expect(env.FOO).toBe("1");
  });

  test("injects A home for the A account", () => {
    const env = resolveSessionEnv({ model: "kimi-code/k3@a" });
    expect(env.KIMI_CODE_HOME).toBe(HOME_A);
  });

  test("does not require an existing env object", () => {
    const env = resolveSessionEnv({ model: undefined });
    expect(env.KIMI_CODE_HOME).toBe(HOME_A);
  });
});
