#!/usr/bin/env node
// Downloads the official, unpatched libghostty-vt WASM release pinned in ../VERSION,
// verifies its SHA-256 and its upstream minisign signature, and writes
// ../wasm/ghostty-vt.wasm. `--verify` checks the committed file without any network.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const moduleDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const pin = JSON.parse(await fs.readFile(path.join(moduleDir, "VERSION"), "utf8"));
const target = path.join(moduleDir, "wasm", "ghostty-vt.wasm");

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

// minisign "ED" signatures are Ed25519 over the BLAKE2b-512 digest of the file.
function verifyMinisign(bytes, signatureFile, publicKeyBase64) {
  const publicKey = Buffer.from(publicKeyBase64, "base64");
  const signature = Buffer.from(signatureFile.split("\n")[1], "base64");
  const keyId = publicKey.subarray(2, 10);
  if (signature.subarray(0, 2).toString() !== "ED" || !signature.subarray(2, 10).equals(keyId)) {
    return false;
  }
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  const key = crypto.createPublicKey({
    key: Buffer.concat([spkiPrefix, publicKey.subarray(10)]),
    format: "der",
    type: "spki",
  });
  const digest = crypto.createHash("blake2b512").update(bytes).digest();
  return crypto.verify(null, digest, key, signature.subarray(10));
}

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`GET ${url} failed: ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function assertPinned(bytes) {
  const actual = sha256(bytes);
  if (actual !== pin.sha256) {
    throw new Error(`ghostty-vt.wasm sha256 ${actual} does not match VERSION ${pin.sha256}`);
  }
}

if (process.argv.includes("--verify")) {
  assertPinned(await fs.readFile(target));
  console.log(`ghostty-vt.wasm matches libghostty-vt ${pin.version} (${pin.sha256})`);
} else {
  const wasm = await download(pin.releaseUrl);
  const signature = (await download(pin.signatureUrl)).toString("utf8");
  assertPinned(wasm);
  if (!verifyMinisign(wasm, signature, pin.minisignPublicKey)) {
    throw new Error("ghostty-vt.wasm minisign signature does not verify");
  }
  await fs.writeFile(target, wasm);
  console.log(`wrote ${target} (${wasm.length} bytes, sha256 and minisign verified)`);
}
