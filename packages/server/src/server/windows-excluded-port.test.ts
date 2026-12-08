import { expect, test, vi } from "vitest";
import { describeWindowsExcludedPort } from "./windows-excluded-port.js";

const ipv4Exclusions = [
  "Protocol tcp Port Exclusion Ranges",
  "",
  "Start Port    End Port",
  "----------    --------",
  "      5357        5357",
  "      6691        6790     *",
  "     50000       50059",
  "",
  "* - Administered port exclusions.",
].join("\r\n");

function listenError(code: string, address = "127.0.0.1", port = 6767) {
  return Object.assign(new Error(code), { code, syscall: "listen", address, port });
}

test.each(["EACCES", "EADDRINUSE"])("explains a Windows IPv4 excluded port on %s", async (code) => {
  const readRanges = vi.fn(async () => ipv4Exclusions);
  await expect(
    describeWindowsExcludedPort({ error: listenError(code), platform: "win32", readRanges }),
  ).resolves.toBe(
    "Cannot listen on 127.0.0.1:6767 (Windows excluded TCP range 6691–6790). Choose a free port outside the excluded ranges. " +
      "Change daemon.listen in config.json or with paseo daemon config set daemon.listen <host>:<port>. For paseo daemon run, set PASEO_LISTEN.",
  );
  expect(readRanges).toHaveBeenCalledExactlyOnceWith("ipv4");
});

test("checks IPv6 exclusions and includes both bounds in the message", async () => {
  const readRanges = vi.fn(async () => "      5357        5357\r\n");
  await expect(
    describeWindowsExcludedPort({
      error: listenError("EACCES", "::1", 5357),
      platform: "win32",
      readRanges,
    }),
  ).resolves.toMatch(/^Cannot listen on \[::1\]:5357 \(Windows excluded TCP range 5357–5357\)/);
  expect(readRanges).toHaveBeenCalledExactlyOnceWith("ipv6");
});

test("keeps the original error when Windows does not confirm a matching exclusion", async () => {
  await expect(
    describeWindowsExcludedPort({
      error: listenError("EACCES", "127.0.0.1", 6791),
      platform: "win32",
      readRanges: async () => ipv4Exclusions,
    }),
  ).resolves.toBeNull();
  await expect(
    describeWindowsExcludedPort({
      error: listenError("EACCES"),
      platform: "win32",
      readRanges: async () => {
        throw new Error("netsh unavailable");
      },
    }),
  ).resolves.toBeNull();
});

test.each([
  { error: listenError("EACCES"), platform: "linux" },
  { error: listenError("EADDRNOTAVAIL"), platform: "win32" },
  {
    error: Object.assign(new Error("read denied"), { code: "EACCES", syscall: "read" }),
    platform: "win32",
  },
  { error: listenError("EACCES", "\\\\.\\pipe\\paseo"), platform: "win32" },
] as const)(
  "ignores failures outside Windows TCP listen permission or conflict errors",
  async ({ error, platform }) => {
    const readRanges = vi.fn(async () => ipv4Exclusions);
    await expect(describeWindowsExcludedPort({ error, platform, readRanges })).resolves.toBeNull();
    expect(readRanges).not.toHaveBeenCalled();
  },
);
