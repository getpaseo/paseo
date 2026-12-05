// The isolated daemon sees a slow filesystem only for the project marked by the browser test.
const { existsSync } = require("node:fs");
const fs = require("node:fs/promises");
const { syncBuiltinESMExports } = require("node:module");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const stat = fs.stat;
fs.stat = async function (file, ...options) {
  if (typeof file === "string" && path.basename(file) === "paseo.json") {
    const marker = path.join(path.dirname(file), ".e2e-stall-project-config");
    while (existsSync(marker)) await delay(50);
  }
  return stat(file, ...options);
};
syncBuiltinESMExports();
