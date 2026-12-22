import { createHash, createPublicKey, verify } from "node:crypto";

/**
 * Whether `signatureFile`, the text of a `.minisig`, signs `bytes` with the key.
 * Only minisign's prehashed "ED" format is accepted: Ed25519 over the BLAKE2b-512
 * digest, plus a second signature that covers the trusted comment.
 */
export function verifyMinisign(bytes, signatureFile, publicKeyBase64) {
  const publicKey = Buffer.from(publicKeyBase64, "base64");
  const [, encodedSignature = "", commentLine = "", encodedGlobalSignature = ""] =
    signatureFile.split("\n");
  const signature = Buffer.from(encodedSignature, "base64");
  const keyId = publicKey.subarray(2, 10);
  if (signature.subarray(0, 2).toString() !== "ED" || !signature.subarray(2, 10).equals(keyId)) {
    return false;
  }
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  const key = createPublicKey({
    key: Buffer.concat([spkiPrefix, publicKey.subarray(10)]),
    format: "der",
    type: "spki",
  });
  const digest = createHash("blake2b512").update(bytes).digest();
  const signed = signature.subarray(10);
  const comment = Buffer.from(commentLine.replace(/^trusted comment: /, ""));
  return (
    verify(null, digest, key, signed) &&
    verify(
      null,
      Buffer.concat([signed, comment]),
      key,
      Buffer.from(encodedGlobalSignature, "base64"),
    )
  );
}

async function fetchBytes(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Downloading ${url} failed: HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/** The bytes at `url`, once they match the pinned SHA-256. Throws otherwise. */
export async function downloadPinned({ url, sha256 }) {
  const bytes = await fetchBytes(url);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== sha256) {
    throw new Error(`SHA-256 mismatch for ${url}: expected ${sha256}, got ${actual}`);
  }
  return bytes;
}

/**
 * `downloadPinned`, for a release that is also signed: the `.minisig` at
 * `signatureUrl` must sign the bytes with `publicKey`.
 */
export async function downloadVerified({ url, signatureUrl, sha256, publicKey }) {
  const bytes = await downloadPinned({ url, sha256 });
  const signature = (await fetchBytes(signatureUrl)).toString("utf8");
  if (!verifyMinisign(bytes, signature, publicKey)) {
    throw new Error(`Invalid minisign signature for ${url}`);
  }
  return bytes;
}
