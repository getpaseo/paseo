import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import test from "node:test";

import { verifyMinisign } from "./minisign.mjs";

// Signs the way `minisign -S` does.
function signer() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyId = randomBytes(8);
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return {
    publicKey: Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64"),
    sign(bytes, comment) {
      const digest = createHash("blake2b512").update(bytes).digest();
      const signature = sign(null, digest, privateKey);
      const global = sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey);
      return [
        "untrusted comment: signature",
        Buffer.concat([Buffer.from("ED"), keyId, signature]).toString("base64"),
        `trusted comment: ${comment}`,
        global.toString("base64"),
        "",
      ].join("\n");
    },
  };
}

const bytes = Buffer.from("release archive");

test("accepts a file signed with the key", () => {
  const key = signer();
  assert.equal(verifyMinisign(bytes, key.sign(bytes, "file:a"), key.publicKey), true);
});

test("rejects other bytes, another comment, another key and no signature", () => {
  const key = signer();
  const signature = key.sign(bytes, "file:a");
  assert.equal(verifyMinisign(Buffer.from("tampered"), signature, key.publicKey), false);
  assert.equal(verifyMinisign(bytes, signature.replace("file:a", "file:b"), key.publicKey), false);
  assert.equal(verifyMinisign(bytes, signature, signer().publicKey), false);
  assert.equal(verifyMinisign(bytes, "", key.publicKey), false);
});
