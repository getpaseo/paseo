import assert from "node:assert/strict";
import { openSync } from "node:fs";
import { probeExecutable } from "../executable-resolution.js";

const descriptorLimit = Number(process.argv[2]);

assert.equal(await probeExecutable("/bin/sh/invalid"), false);
assert.throws(
  () => {
    for (let i = 0; i < descriptorLimit; i++) {
      openSync("/dev/null", "r");
    }
  },
  { code: "EMFILE" },
);

assert.equal(await probeExecutable("/bin/sh"), true);
assert.equal(await probeExecutable("/bin"), false);
assert.equal(await probeExecutable("/bin/missing-paseo-test-cli"), false);
