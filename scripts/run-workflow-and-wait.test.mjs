import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("./run-workflow-and-wait.sh", import.meta.url));

// The run reports in_progress for `polls` status checks, then completed with `conclusion`.
// `gh run watch` always fails, as it does when the network drops mid-watch.
const FAKE_GH = `#!/usr/bin/env bash
case "$1 $2" in
  "workflow run") ;;
  "run list") echo 7 ;;
  "run watch") exit 1 ;;
  "run view")
    if [[ "$*" == *"--json status"* ]]; then
      count="$(cat "$SIM/polls")"
      if (( count > 0 )); then echo $((count - 1)) > "$SIM/polls"; echo in_progress; else echo completed; fi
    else
      echo "$CONCLUSION"
    fi ;;
  *) exit 2 ;;
esac
`;

function runAndWait({ polls, conclusion }) {
  const sim = mkdtempSync(path.join(tmpdir(), "paseo-run-and-wait-"));
  try {
    mkdirSync(path.join(sim, "bin"));
    writeFileSync(path.join(sim, "bin", "gh"), FAKE_GH);
    writeFileSync(path.join(sim, "bin", "sleep"), "#!/usr/bin/env bash\n");
    chmodSync(path.join(sim, "bin", "gh"), 0o755);
    chmodSync(path.join(sim, "bin", "sleep"), 0o755);
    writeFileSync(path.join(sim, "polls"), String(polls));
    return spawnSync("bash", [scriptPath, "desktop-release.yml", "Desktop Nightly 1"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${path.join(sim, "bin")}:${process.env.PATH}`,
        SIM: sim,
        CONCLUSION: conclusion,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "getpaseo/paseo",
      },
    });
  } finally {
    rmSync(sim, { recursive: true, force: true });
  }
}

test("a watch that drops while the run is going keeps waiting for the run's result", () => {
  const result = runAndWait({ polls: 3, conclusion: "success" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "7\n");
});

test("a run that finishes without success fails after printing its id", () => {
  const result = runAndWait({ polls: 1, conclusion: "failure" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "7\n");
  assert.match(result.stderr, /finished with failure/);
});
