import { describe, expect, test } from "vitest";

import {
  discoverAvailableAgentShells,
  hasExplicitProviderShell,
  normalizeAgentShell,
  resolveInheritedAgentShell,
} from "./agent-shell.js";

describe("normalizeAgentShell", () => {
  test("returns trimmed path or null for empty values", () => {
    expect(normalizeAgentShell("/bin/bash")).toBe("/bin/bash");
    expect(normalizeAgentShell("  /usr/bin/fish  ")).toBe("/usr/bin/fish");
    expect(normalizeAgentShell("")).toBeNull();
    expect(normalizeAgentShell("   ")).toBeNull();
    expect(normalizeAgentShell(null)).toBeNull();
    expect(normalizeAgentShell(undefined)).toBeNull();
  });
});

describe("resolveInheritedAgentShell", () => {
  test("reads SHELL on POSIX and falls back to /bin/sh", () => {
    expect(resolveInheritedAgentShell({ SHELL: "/bin/zsh" }, "linux")).toBe("/bin/zsh");
    expect(resolveInheritedAgentShell({ SHELL: "  " }, "darwin")).toBe("/bin/sh");
    expect(resolveInheritedAgentShell({}, "linux")).toBe("/bin/sh");
  });

  test("prefers SHELL then COMSPEC on Windows", () => {
    expect(
      resolveInheritedAgentShell(
        {
          SHELL: "C:\\Program Files\\Git\\bin\\bash.exe",
          COMSPEC: "C:\\Windows\\System32\\cmd.exe",
        },
        "win32",
      ),
    ).toBe("C:\\Program Files\\Git\\bin\\bash.exe");
    expect(resolveInheritedAgentShell({ ComSpec: "C:\\Windows\\System32\\cmd.exe" }, "win32")).toBe(
      "C:\\Windows\\System32\\cmd.exe",
    );
    expect(resolveInheritedAgentShell({}, "win32")).toBeNull();
  });
});

describe("discoverAvailableAgentShells", () => {
  test("parses /etc/shells, excludes restricted shells, and deduplicates usr-merged aliases while keeping /bin/sh", async () => {
    const etcShells = `
# Valid login shells
/bin/sh
/bin/bash
/bin/rbash
/usr/bin/sh
/usr/bin/bash
/usr/bin/systemd-home-fallback-shell
/usr/bin/fish
/bin/fish
/bin/zsh
/usr/bin/zsh
/usr/bin/git-shell
/sbin/nologin
/usr/bin/nu
/nonexistent/shell
`;
    const existing = new Set([
      "/bin/sh",
      "/usr/bin/sh",
      "/bin/bash",
      "/usr/bin/bash",
      "/bin/rbash",
      "/usr/bin/systemd-home-fallback-shell",
      "/bin/fish",
      "/usr/bin/fish",
      "/bin/zsh",
      "/usr/bin/zsh",
      "/usr/bin/git-shell",
      "/sbin/nologin",
      "/usr/bin/nu",
    ]);
    const realpaths: Record<string, string> = {
      "/bin/sh": "/usr/bin/bash",
      "/usr/bin/sh": "/usr/bin/bash",
      "/bin/bash": "/usr/bin/bash",
      "/usr/bin/bash": "/usr/bin/bash",
      "/bin/fish": "/usr/bin/fish",
      "/usr/bin/fish": "/usr/bin/fish",
      "/bin/zsh": "/usr/bin/zsh",
      "/usr/bin/zsh": "/usr/bin/zsh",
      "/usr/bin/nu": "/usr/bin/nu",
    };

    const shells = await discoverAvailableAgentShells({
      platform: "linux",
      env: { SHELL: "/usr/bin/zsh" },
      readFile: async () => etcShells,
      isExecutable: async (p) => existing.has(p),
      resolveRealpath: async (p) => realpaths[p] ?? p,
    });

    expect(shells).toEqual(["/bin/bash", "/bin/sh", "/bin/zsh", "/bin/fish", "/usr/bin/nu"]);
  });

  test("falls back to common POSIX paths when /etc/shells cannot be read", async () => {
    const existing = new Set(["/bin/sh", "/opt/homebrew/bin/bash"]);
    const shells = await discoverAvailableAgentShells({
      platform: "darwin",
      env: {},
      readFile: async () => {
        throw new Error("ENOENT");
      },
      isExecutable: async (p) => existing.has(p),
      resolveRealpath: async (p) => p,
    });

    expect(shells).toEqual(["/opt/homebrew/bin/bash", "/bin/sh"]);
  });
});

describe("hasExplicitProviderShell", () => {
  test("detects direct and inherited SHELL overrides without looping on cycles", () => {
    const providers = {
      claude: { env: { SHELL: "/bin/zsh" } },
      "claude-work": { extends: "claude" },
      codex: { env: { FOO: "bar" } },
      "cycle-a": { extends: "cycle-b" },
      "cycle-b": { extends: "cycle-a" },
    };

    expect(hasExplicitProviderShell("claude", providers, "linux")).toBe(true);
    expect(hasExplicitProviderShell("claude-work", providers, "linux")).toBe(true);
    expect(hasExplicitProviderShell("codex", providers, "linux")).toBe(false);
    expect(hasExplicitProviderShell("cycle-a", providers, "linux")).toBe(false);
  });

  test("matches SHELL case-insensitively on Windows", () => {
    const providers = {
      codex: { env: { shell: "C:\\Program Files\\Git\\bin\\bash.exe" } },
    };
    expect(hasExplicitProviderShell("codex", providers, "win32")).toBe(true);
    expect(hasExplicitProviderShell("codex", providers, "linux")).toBe(false);
  });
});
