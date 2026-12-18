import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { CodexAppServerAgentClient } from "./codex-app-server-agent.js";

test.skipIf(process.platform === "win32").each([true, false])(
  "codex update selects the install home only for standalone binaries (standalone=%s)",
  async (standalone) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "codex-update-")));
    try {
      const exe = path.join(
        root,
        standalone ? "packages/standalone/releases/test/bin/codex" : "bin/codex",
      );
      await mkdir(path.dirname(exe), { recursive: true });
      await writeFile(
        exe,
        '#!/bin/sh\n[ "$1" = update ] || exit 10\nprintf "%s" "$CODEX_HOME" > "$CAPTURE_PATH"\n',
        { mode: 0o755 },
      );
      const command = path.join(root, "codex");
      await symlink(exe, command);
      const capture = path.join(root, "seen");
      const profile = path.join(root, "profile");
      const client = new CodexAppServerAgentClient(createTestLogger(), {
        command: { mode: "replace", argv: [command] },
        env: { CODEX_HOME: profile, CAPTURE_PATH: capture },
      });
      const result = await client.installation.update!({
        signal: new AbortController().signal,
        report: () => {},
      });
      expect(result.status).toBe("succeeded");
      expect(path.relative(root, await readFile(capture, "utf8"))).toBe(
        standalone ? "" : "profile",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
