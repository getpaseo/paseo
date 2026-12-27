// Compiles native/output-mute for the macOS app. Other platforms do not use it.
//
//   --output <path>  write the helper somewhere other than where the app looks for it
//   --host-arch      skip the other architecture, for toolchains that only target their own
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../native/output-mute");
const { values } = parseArgs({
  options: {
    output: { type: "string", default: path.join(root, "build/paseo-output-mute") },
    "host-arch": { type: "boolean", default: false },
  },
});

if (process.platform === "darwin") {
  const universal = ["-arch", "arm64", "-arch", "x86_64"];
  mkdirSync(path.dirname(values.output), { recursive: true });
  execFileSync(
    "clang++",
    [
      "-std=c++17",
      "-O2",
      "-Wall",
      "-Wextra",
      // Matches mac.minimumSystemVersion in electron-builder.yml.
      "-mmacosx-version-min=13.0",
      ...(values["host-arch"] ? [] : universal),
      ...["main", "core_audio", "output_mute_machine"].map((name) => `${root}/src/${name}.cpp`),
      "-framework",
      "CoreAudio",
      "-o",
      values.output,
    ],
    { stdio: "inherit" },
  );
}
