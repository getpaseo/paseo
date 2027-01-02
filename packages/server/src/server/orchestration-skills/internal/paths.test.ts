import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { resolveSkillTargets } from "./paths.js";

describe("orchestration skill paths", () => {
  it("resolves the bundled skill catalog and fixed managed directories under the daemon user's home", () => {
    const repositoryRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../../../..",
    );
    const home = os.homedir();

    expect(resolveSkillTargets()).toEqual({
      sourceDir: path.join(repositoryRoot, "skills"),
      installDirs: [
        path.join(home, ".agents", "skills"),
        path.join(home, ".claude", "skills"),
        path.join(home, ".gemini", "config", "skills"),
      ],
      codexDir: path.join(home, ".codex", "skills"),
    });
  });
});
