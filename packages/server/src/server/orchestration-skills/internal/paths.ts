import os from "node:os";
import path from "node:path";

import { bundledDirectory } from "../../../runtime-assets/index.js";
import type { SkillTargets } from "./operations.js";

export function resolveSkillTargets(home: string = os.homedir()): SkillTargets {
  return {
    sourceDir: bundledDirectory("skills"),
    // Append new install roots to the end — transaction backups reference roots
    // by index, so existing positions must remain stable across upgrades.
    installDirs: [
      path.join(home, ".agents", "skills"),
      path.join(home, ".claude", "skills"),
      path.join(home, ".gemini", "config", "skills"),
    ],
    codexDir: path.join(home, ".codex", "skills"),
  };
}
