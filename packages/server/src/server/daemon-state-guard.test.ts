import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { DaemonStateGuard } from "./daemon-state-guard.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHomeFixture(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "paseo-daemon-state-guard-")));
  tempDirs.push(home);
  mkdirSync(join(home, "workspaces", "wks_0123456789abcdef", "nested"), { recursive: true });
  mkdirSync(join(home, "worktrees", "repo"), { recursive: true });
  writeFileSync(join(home, "config.json"), '{"secret":true}\n');
  writeFileSync(join(home, "workspaces.json"), "{}\n");
  writeFileSync(join(home, "workspaces", "wks_0123456789abcdef", "nested", "notes.txt"), "ok\n");
  return home;
}

describe("DaemonStateGuard", () => {
  test("allows files inside $PASEO_HOME/workspaces for scoped principals", () => {
    const home = createHomeFixture();
    const guard = new DaemonStateGuard({
      paseoHome: home,
      canAccessDaemonState: () => false,
    });

    const workspaceDir = join(home, "workspaces", "wks_0123456789abcdef");
    expect(guard.reachesDaemonState({ cwd: workspaceDir })).toBe(false);
    expect(
      guard.reachesDaemonState({ cwd: workspaceDir, relativePath: join("nested", "notes.txt") }),
    ).toBe(false);
    expect(guard.reachesDaemonState({ cwd: workspaceDir, relativePath: "future-file.txt" })).toBe(
      false,
    );
  });

  test("blocks .. traversal and symlinks escaping $PASEO_HOME/workspaces for scoped principals", () => {
    const home = createHomeFixture();
    const guard = new DaemonStateGuard({
      paseoHome: home,
      canAccessDaemonState: () => false,
    });

    const workspaceDir = join(home, "workspaces", "wks_0123456789abcdef");
    symlinkSync(join(home, "config.json"), join(workspaceDir, "escape-config.json"));
    symlinkSync(home, join(workspaceDir, "escape-home"));

    expect(guard.reachesDaemonState({ cwd: home, relativePath: "config.json" })).toBe(true);
    expect(guard.reachesDaemonState({ cwd: home, relativePath: "workspaces.json" })).toBe(true);
    expect(
      guard.reachesDaemonState({
        cwd: workspaceDir,
        relativePath: join("..", "..", "config.json"),
      }),
    ).toBe(true);
    expect(
      guard.reachesDaemonState({ cwd: workspaceDir, relativePath: "escape-config.json" }),
    ).toBe(true);
    expect(
      guard.reachesDaemonState({
        cwd: workspaceDir,
        relativePath: join("escape-home", "config.json"),
      }),
    ).toBe(true);
    expect(
      guard.reachesDaemonState({
        cwd: workspaceDir,
        relativePath: join("escape-home", "nonexistent-secret.json"),
      }),
    ).toBe(true);
  });

  test.each(["paseo.db", "paseo.db-wal", "paseo.db-shm", "paseo.db-journal", "PASEO.DB"])(
    "refuses %s to callers with full access, also through a symlink",
    (name) => {
      const home = createHomeFixture();
      const guard = new DaemonStateGuard({
        paseoHome: home,
        canAccessDaemonState: () => true,
      });
      writeFileSync(join(home, name), "");
      const workspaceDir = join(home, "workspaces", "wks_0123456789abcdef");
      symlinkSync(join(home, name), join(workspaceDir, "database"));

      expect(guard.reachesDaemonState({ cwd: home, relativePath: name })).toBe(true);
      expect(guard.reachesDaemonState({ cwd: workspaceDir, relativePath: "database" })).toBe(true);
    },
  );

  test("allows non-blanket-banned daemon state paths when caller has full access", () => {
    const home = createHomeFixture();
    const guard = new DaemonStateGuard({
      paseoHome: home,
      canAccessDaemonState: () => true,
    });

    expect(guard.reachesDaemonState({ cwd: home, relativePath: "config.json" })).toBe(false);
    expect(guard.reachesDaemonState({ cwd: home, relativePath: "client-keypair.json" })).toBe(true);
    expect(guard.reachesDaemonState({ cwd: home, relativePath: ".client-keypair.json.tmp" })).toBe(
      true,
    );
  });

  test.each(["daemon-signing-keypair.json", ".daemon-signing-keypair.json.1234.abcd"])(
    "refuses %s, the daemon's signing key, even to owners",
    (relativePath) => {
      const home = createHomeFixture();
      const guard = new DaemonStateGuard({ paseoHome: home, canAccessDaemonState: () => true });

      expect(guard.reachesDaemonState({ cwd: home, relativePath })).toBe(true);
    },
  );
});
