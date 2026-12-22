import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";

import { downloadPinned, downloadVerified, verifyMinisign } from "./minisign.mjs";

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

async function serve(t, files) {
  const server = createServer((request, response) => {
    const body = files[request.url];
    response.writeHead(body === undefined ? 404 : 200);
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test("downloads a release only when its hash and signature both hold", async (t) => {
  const key = signer();
  const origin = await serve(t, {
    "/archive": bytes,
    "/archive.minisig": key.sign(bytes, "file:a"),
    "/forged.minisig": signer().sign(bytes, "file:a"),
  });
  const release = {
    url: `${origin}/archive`,
    signatureUrl: `${origin}/archive.minisig`,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    publicKey: key.publicKey,
  };

  assert.deepEqual(await downloadPinned(release), bytes);
  assert.deepEqual(await downloadVerified(release), bytes);
  await assert.rejects(downloadVerified({ ...release, sha256: "0" }), /SHA-256 mismatch/);
  await assert.rejects(
    downloadVerified({ ...release, signatureUrl: `${origin}/forged.minisig` }),
    /Invalid minisign signature/,
  );
  await assert.rejects(downloadPinned({ ...release, url: `${origin}/missing` }), /HTTP 404/);
});
