import { p256, p384, p521 } from "@noble/curves/nist.js";
import { bytesToNumberBE, numberToBytesBE } from "@noble/curves/utils.js";
import { describe, expect, it } from "vitest";
import { createNobleSubtleCrypto, installSubtleCrypto } from "./web-crypto";

// Node's Web Crypto is the reference: whatever one side produces, the other has to accept.
const reference = globalThis.crypto.subtle;
const noble = createNobleSubtleCrypto();

function random(length: number): Uint8Array<ArrayBuffer> {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

function view(buffer: ArrayBuffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(buffer);
}

function flipLastByte(data: ArrayBuffer): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(data.slice(0));
  copy[copy.length - 1] ^= 1;
  return copy;
}

const ECDSA_CURVES = [
  { namedCurve: "P-256", hash: "SHA-256", order: p256.Point.CURVE().n, size: 32 },
  { namedCurve: "P-384", hash: "SHA-384", order: p384.Point.CURVE().n, size: 48 },
  { namedCurve: "P-521", hash: "SHA-512", order: p521.Point.CURVE().n, size: 66 },
] as const;

describe("the @noble Web Crypto subset", () => {
  it("hashes as Web Crypto does", async () => {
    const data = random(1000);
    for (const hash of ["SHA-1", "SHA-256", "SHA-384", "SHA-512"]) {
      expect(view(await noble.digest(hash, data))).toEqual(
        view(await reference.digest(hash, data)),
      );
    }
  });

  it("seals and opens AES-GCM interchangeably with Web Crypto, and refuses a bad tag", async () => {
    for (const keyLength of [16, 32]) {
      const raw = random(keyLength);
      const ours = await noble.importKey("raw", raw, { name: "AES-GCM" }, false, [
        "encrypt",
        "decrypt",
      ]);
      const theirs = await reference.importKey("raw", raw, { name: "AES-GCM" }, false, [
        "encrypt",
        "decrypt",
      ]);
      const params = { name: "AES-GCM", iv: random(12), additionalData: random(4) };
      const plain = random(100);

      const sealedByUs = await noble.encrypt(params, ours, plain);
      expect(view(await reference.decrypt(params, theirs, sealedByUs))).toEqual(plain);
      const sealedByThem = await reference.encrypt(params, theirs, plain);
      expect(view(await noble.decrypt(params, ours, sealedByThem))).toEqual(plain);

      await expect(noble.decrypt(params, ours, flipLastByte(sealedByThem))).rejects.toMatchObject({
        name: "OperationError",
      });
    }
  });

  it("runs AES-CTR as Web Crypto does across counter carries, leaving the counter as given", async () => {
    const raw = random(32);
    const ours = await noble.importKey("raw", raw, { name: "AES-CTR" }, false, ["encrypt"]);
    const theirs = await reference.importKey("raw", raw, { name: "AES-CTR" }, false, ["encrypt"]);
    const counters = [
      random(16),
      new Uint8Array([...new Uint8Array(8), 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xfe]),
      new Uint8Array([...new Uint8Array(4), ...new Uint8Array(12).fill(0xff)]),
      new Uint8Array(16).fill(0xff),
    ];
    for (const counter of counters) {
      const given = counter.slice();
      const params = { name: "AES-CTR", counter, length: 128 };
      const plain = random(200);
      expect(view(await noble.encrypt(params, ours, plain))).toEqual(
        view(await reference.encrypt(params, theirs, plain)),
      );
      expect(counter).toEqual(given);
    }
  });

  it("makes and checks HMACs as Web Crypto does", async () => {
    for (const hash of ["SHA-1", "SHA-256", "SHA-512"]) {
      const raw = random(32);
      const ours = await noble.importKey("raw", raw, { name: "HMAC", hash }, false, [
        "sign",
        "verify",
      ]);
      const theirs = await reference.importKey("raw", raw, { name: "HMAC", hash }, false, ["sign"]);
      const data = random(64);
      const mac = await noble.sign("HMAC", ours, data);
      expect(view(mac)).toEqual(view(await reference.sign("HMAC", theirs, data)));
      expect(await noble.verify("HMAC", ours, mac, data)).toBe(true);
      expect(await noble.verify("HMAC", ours, flipLastByte(mac), data)).toBe(false);
    }
  });

  it("agrees with Web Crypto on an X25519 shared secret", async () => {
    const ours = await noble.generateKey({ name: "X25519" }, true, ["deriveBits"]);
    const theirs = await reference.generateKey({ name: "X25519" }, true, ["deriveBits"]);
    const ourPublic = await noble.exportKey("raw", ours.publicKey);
    const theirPublic = await reference.exportKey("raw", theirs.publicKey);

    const theirsAsOurs = await noble.importKey("raw", theirPublic, { name: "X25519" }, false, []);
    const oursAsTheirs = await reference.importKey("raw", ourPublic, { name: "X25519" }, false, []);
    const sharedByUs = await noble.deriveBits(
      { name: "X25519", public: theirsAsOurs },
      ours.privateKey,
      256,
    );
    const sharedByThem = await reference.deriveBits(
      { name: "X25519", public: oursAsTheirs },
      theirs.privateKey,
      256,
    );
    expect(view(sharedByUs)).toEqual(view(sharedByThem));
  });

  it("agrees with Web Crypto on an ECDH P-256 shared secret", async () => {
    const algorithm = { name: "ECDH", namedCurve: "P-256" };
    const ours = await noble.generateKey(algorithm, true, ["deriveBits"]);
    const theirs = await reference.generateKey(algorithm, true, ["deriveBits"]);
    const ourPublic = await noble.exportKey("raw", ours.publicKey);
    expect(view(ourPublic)[0]).toBe(4);
    const theirPublic = await reference.exportKey("raw", theirs.publicKey);

    const theirsAsOurs = await noble.importKey("raw", theirPublic, algorithm, false, []);
    const oursAsTheirs = await reference.importKey("raw", ourPublic, algorithm, false, []);
    const sharedByUs = await noble.deriveBits(
      { name: "ECDH", public: theirsAsOurs },
      ours.privateKey,
      256,
    );
    const sharedByThem = await reference.deriveBits(
      { name: "ECDH", public: oursAsTheirs },
      theirs.privateKey,
      256,
    );
    expect(view(sharedByUs)).toEqual(view(sharedByThem));
  });

  it("verifies Ed25519 signatures from Web Crypto and refuses altered ones", async () => {
    const pair = await reference.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const data = random(80);
    const signature = await reference.sign({ name: "Ed25519" }, pair.privateKey, data);
    const key = await noble.importKey(
      "raw",
      await reference.exportKey("raw", pair.publicKey),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    expect(await noble.verify({ name: "Ed25519" }, key, signature, data)).toBe(true);
    expect(await noble.verify({ name: "Ed25519" }, key, flipLastByte(signature), data)).toBe(false);
    expect(await noble.verify({ name: "Ed25519" }, key, random(10), data)).toBe(false);
  });

  it("verifies ECDSA signatures from Web Crypto on every curve, with either s", async () => {
    for (const { namedCurve, hash, order, size } of ECDSA_CURVES) {
      const algorithm = { name: "ECDSA", namedCurve };
      const pair = await reference.generateKey(algorithm, true, ["sign", "verify"]);
      const key = await noble.importKey(
        "raw",
        await reference.exportKey("raw", pair.publicKey),
        algorithm,
        false,
        ["verify"],
      );
      const params = { name: "ECDSA", hash };
      const data = random(50);
      const signature = view(await reference.sign(params, pair.privateKey, data));
      const otherS = new Uint8Array([
        ...signature.subarray(0, size),
        ...numberToBytesBE(order - bytesToNumberBE(signature.subarray(size)), size),
      ]);

      expect(await reference.verify(params, pair.publicKey, otherS, data)).toBe(true);
      expect(await noble.verify(params, key, signature, data)).toBe(true);
      expect(await noble.verify(params, key, otherS, data)).toBe(true);
      expect(await noble.verify(params, key, flipLastByte(signature.buffer), data)).toBe(false);
    }
  });

  it("verifies RSA PKCS#1 v1.5 signatures from Web Crypto and refuses altered ones", async () => {
    for (const hash of ["SHA-256", "SHA-512"]) {
      const algorithm = {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash,
      };
      const pair = await reference.generateKey(algorithm, true, ["sign", "verify"]);
      const jwk = await reference.exportKey("jwk", pair.publicKey);
      const key = await noble.importKey(
        "jwk",
        { kty: "RSA", n: jwk.n, e: jwk.e },
        { name: "RSASSA-PKCS1-v1_5", hash },
        false,
        ["verify"],
      );
      const data = random(120);
      const signature = await reference.sign("RSASSA-PKCS1-v1_5", pair.privateKey, data);

      expect(await noble.verify("RSASSA-PKCS1-v1_5", key, signature, data)).toBe(true);
      expect(await noble.verify("RSASSA-PKCS1-v1_5", key, flipLastByte(signature), data)).toBe(
        false,
      );
      expect(await noble.verify("RSASSA-PKCS1-v1_5", key, random(255), data)).toBe(false);
    }
  });

  it("refuses what it does not implement, as Web Crypto refuses an unknown algorithm", async () => {
    await expect(
      noble.importKey("pkcs8", random(48), { name: "Ed25519" }, false, ["sign"]),
    ).rejects.toMatchObject({ name: "NotSupportedError" });
    await expect(noble.generateKey({ name: "RSA-PSS" }, false, ["sign"])).rejects.toMatchObject({
      name: "NotSupportedError",
    });
    await expect(noble.digest("MD5", random(4))).rejects.toMatchObject({
      name: "NotSupportedError",
    });
  });

  it("is installed only where the runtime has no subtle", () => {
    const bare = { crypto: {} };
    installSubtleCrypto(bare);
    expect(Reflect.get(bare.crypto, "subtle")).toHaveProperty("encrypt");

    const native = { crypto: { subtle: reference } };
    installSubtleCrypto(native);
    expect(native.crypto.subtle).toBe(reference);
  });
});
