import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { writeChecksums } from "./release-checksums.mjs";

test("checksums every uploaded asset without including manifests or itself", async () => {
  const artifacts = path.join(process.cwd(), ".artifacts");
  mkdirSync(artifacts, { recursive: true });
  const dir = mkdtempSync(path.join(artifacts, "checksums-"));
  try {
    writeFileSync(path.join(dir, "Paseo file.zip"), "abc");
    writeFileSync(path.join(dir, "latest.yml"), "manifest");
    await writeChecksums(dir, "SHA256SUMS-desktop.txt");
    assert.equal(
      readFileSync(path.join(dir, "SHA256SUMS-desktop.txt"), "utf8"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  Paseo file.zip\n",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
