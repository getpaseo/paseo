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
