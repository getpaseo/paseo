const { execFileSync } = require("node:child_process");
const path = require("node:path");

if (process.platform === "darwin") {
  // The packaging target can differ from the build host. Node-API is ABI stable.
  execFileSync(
    "xcrun",
    [
      "clang",
      "-arch",
      "arm64",
      "-arch",
      "x86_64",
      "-mmacosx-version-min=13.0",
      "-bundle",
      "-undefined",
      "dynamic_lookup",
      "-fobjc-arc",
      "-framework",
      "Foundation",
      "-framework",
      "UserNotifications",
      "-I",
      path.resolve(path.dirname(process.execPath), "../include/node"),
      "native/notification-permission.m",
      "-o",
      "dist/notification-permission.node",
    ],
    { stdio: "inherit" },
  );
}
