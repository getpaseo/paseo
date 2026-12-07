import { spawnSync } from "node:child_process";

// npm is a .cmd shim on Windows. Keep the command shell-independent in paseo.json
// and pass the sharp setting only to the install process.
const result = spawnSync("npm ci", {
  shell: true,
  stdio: "inherit",
  env: { ...process.env, SHARP_IGNORE_GLOBAL_LIBVIPS: "1" },
});

if (result.error) {
  console.error(`Failed to start npm ci: ${result.error.message}`);
}
process.exitCode = result.status ?? 1;
