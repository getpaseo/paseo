import { ctr, gcm } from "@noble/ciphers/aes.js";
import { equalBytes } from "@noble/ciphers/utils.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { p256, p384, p521 } from "@noble/curves/nist.js";
import { bytesToNumberBE, numberToBytesBE } from "@noble/curves/utils.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha1 } from "@noble/hashes/legacy.js";
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import { fromBase64 } from "./base64";

/*
 * The part of Web Crypto the SSH client (undershell) calls, on the @noble primitives the relay
 * already ships. Hermes has no `crypto.subtle`, and undershell reads it once when it loads. Names
 * and formats outside that part are refused the way Web Crypto refuses an algorithm it lacks, so a
 * gap shows up as a NotSupportedError rather than a wrong answer.
 */

const HASHES = { "SHA-1": sha1, "SHA-256": sha256, "SHA-384": sha384, "SHA-512": sha512 };
type HashName = keyof typeof HASHES;

const CURVES = {
  "P-256": { curve: p256, size: 32 },
  "P-384": { curve: p384, size: 48 },
  "P-521": { curve: p521, size: 66 },
};
type CurveName = keyof typeof CURVES;

/** EMSA-PKCS1-v1_5 DigestInfo prefixes (RFC 8017 §9.2, note 1). */
const DIGEST_INFO: Record<HashName, string> = {
  "SHA-1": "3021300906052b0e03021a05000414",
  "SHA-256": "3031300d060960864801650304020105000420",
  "SHA-384": "3041300d060960864801650304020205000430",
  "SHA-512": "3051300d060960864801650304020305000440",
};

type AesName = "AES-GCM" | "AES-CTR";
type KeyType = "secret" | "public" | "private";

type KeyMaterial =
  | { kind: "aes"; name: AesName; bytes: Uint8Array }
  | { kind: "hmac"; hash: HashName; bytes: Uint8Array }
  | { kind: "x25519-public"; bytes: Uint8Array }
  | { kind: "x25519-private"; bytes: Uint8Array }
  | { kind: "ec-public"; name: "ECDH" | "ECDSA"; curve: CurveName; point: Uint8Array }
  | { kind: "ec-private"; curve: CurveName; scalar: Uint8Array }
  | { kind: "ed25519-public"; bytes: Uint8Array }
  | { kind: "rsa-public"; hash: HashName; modulus: bigint; exponent: bigint; size: number };

type RsaPublicKey = Extract<KeyMaterial, { kind: "rsa-public" }>;

/** The CryptoKey fields callers read. The key material is kept in `MATERIAL`, out of reach. */
export interface NobleCryptoKey {
  readonly type: KeyType;
  readonly extractable: boolean;
  readonly algorithm: { readonly name: string; readonly namedCurve?: string };
  readonly usages: readonly string[];
}

export interface NobleCryptoKeyPair {
  publicKey: NobleCryptoKey;
  privateKey: NobleCryptoKey;
}

export interface NobleSubtleCrypto {
  digest(algorithm: unknown, data: unknown): Promise<ArrayBuffer>;
  importKey(
    format: string,
    keyData: unknown,
    algorithm: unknown,
    extractable: boolean,
    usages: readonly string[],
  ): Promise<NobleCryptoKey>;
  generateKey(
    algorithm: unknown,
    extractable: boolean,
    usages: readonly string[],
  ): Promise<NobleCryptoKeyPair>;
  exportKey(format: string, key: NobleCryptoKey): Promise<ArrayBuffer>;
  deriveBits(
    algorithm: unknown,
    baseKey: NobleCryptoKey,
    length: number | null,
  ): Promise<ArrayBuffer>;
  sign(algorithm: unknown, key: NobleCryptoKey, data: unknown): Promise<ArrayBuffer>;
  verify(
    algorithm: unknown,
    key: NobleCryptoKey,
    signature: unknown,
    data: unknown,
  ): Promise<boolean>;
  encrypt(algorithm: unknown, key: NobleCryptoKey, data: unknown): Promise<ArrayBuffer>;
  decrypt(algorithm: unknown, key: NobleCryptoKey, data: unknown): Promise<ArrayBuffer>;
}

interface ImportedKey {
  type: KeyType;
  material: KeyMaterial;
}

const MATERIAL = new WeakMap<object, KeyMaterial>();

function notSupported(what: string): DOMException {
  return new DOMException(`${what} is not supported here`, "NotSupportedError");
}

function dataError(message: string): DOMException {
  return new DOMException(message, "DataError");
}

function operationError(message: string): DOMException {
  return new DOMException(message, "OperationError");
}

function invalidAccess(message: string): DOMException {
  return new DOMException(message, "InvalidAccessError");
}

/** A member of an algorithm dictionary; a bare algorithm name has none. */
function param(algorithm: unknown, key: string): unknown {
  return typeof algorithm === "object" && algorithm !== null
    ? Reflect.get(algorithm, key)
    : undefined;
}

function algorithmName(algorithm: unknown): string {
  const name = typeof algorithm === "string" ? algorithm : param(algorithm, "name");
  if (typeof name !== "string") throw new TypeError("the algorithm has no name");
  return name;
}

function isHashName(name: string): name is HashName {
  return Object.hasOwn(HASHES, name);
}

function isCurveName(name: unknown): name is CurveName {
  return typeof name === "string" && Object.hasOwn(CURVES, name);
}

function hashName(value: unknown): HashName {
  const name = algorithmName(value);
  if (!isHashName(name)) throw notSupported(`hash ${name}`);
  return name;
}

function curveName(value: unknown): CurveName {
  if (!isCurveName(value)) throw notSupported(`curve ${String(value)}`);
  return value;
}

function bytes(value: unknown, what: string): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError(`${what} is not a BufferSource`);
}

function arrayBuffer(data: Uint8Array): ArrayBuffer {
  return data.slice().buffer;
}

function fromBase64Url(text: string): Uint8Array {
  return fromBase64(text.replace(/-/g, "+").replace(/_/g, "/"));
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index++) {
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

function createKey(key: NobleCryptoKey, material: KeyMaterial): NobleCryptoKey {
  const frozen: NobleCryptoKey = Object.freeze({ ...key, usages: Object.freeze([...key.usages]) });
  MATERIAL.set(frozen, material);
  return frozen;
}

function materialOf(key: object): KeyMaterial {
  const material = MATERIAL.get(key);
  if (!material) throw new TypeError("the key was not made by this implementation");
  return material;
}

function usableMaterial(key: NobleCryptoKey, usage: string): KeyMaterial {
  if (!key.usages.includes(usage)) throw invalidAccess(`the key cannot be used to ${usage}`);
  return materialOf(key);
}

function importRaw(name: string, data: Uint8Array, algorithm: unknown): ImportedKey {
  switch (name) {
    case "AES-GCM":
    case "AES-CTR":
      if (![16, 24, 32].includes(data.length)) throw dataError("an AES key is 16, 24 or 32 bytes");
      return { type: "secret", material: { kind: "aes", name, bytes: data.slice() } };
    case "HMAC":
      return {
        type: "secret",
        material: { kind: "hmac", hash: hashName(param(algorithm, "hash")), bytes: data.slice() },
      };
    case "X25519":
      if (data.length !== 32) throw dataError("an X25519 public key is 32 bytes");
      return { type: "public", material: { kind: "x25519-public", bytes: data.slice() } };
    case "Ed25519":
      if (data.length !== 32) throw dataError("an Ed25519 public key is 32 bytes");
      return { type: "public", material: { kind: "ed25519-public", bytes: data.slice() } };
    case "ECDH":
    case "ECDSA": {
      const curve = curveName(param(algorithm, "namedCurve"));
      try {
        CURVES[curve].curve.Point.fromBytes(data).assertValidity();
      } catch (error) {
        throw dataError(`not a point on ${curve}: ${String(error)}`);
      }
      return { type: "public", material: { kind: "ec-public", name, curve, point: data.slice() } };
    }
    default:
      throw notSupported(`raw import of ${name}`);
  }
}

function importRsaJwk(keyData: unknown, algorithm: unknown): ImportedKey {
  const kty = param(keyData, "kty");
  const n = param(keyData, "n");
  const e = param(keyData, "e");
  if (kty !== "RSA" || typeof n !== "string" || typeof e !== "string") {
    throw dataError("not an RSA public JWK");
  }
  if (param(keyData, "d") !== undefined) throw notSupported("RSA private key import");
  const modulus = fromBase64Url(n);
  let leadingZeros = 0;
  while (leadingZeros < modulus.length - 1 && modulus[leadingZeros] === 0) leadingZeros++;
  return {
    type: "public",
    material: {
      kind: "rsa-public",
      hash: hashName(param(algorithm, "hash")),
      modulus: bytesToNumberBE(modulus),
      exponent: bytesToNumberBE(fromBase64Url(e)),
      size: modulus.length - leadingZeros,
    },
  };
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let square = base % modulus;
  let remaining = exponent;
  while (remaining > 0n) {
    if (remaining & 1n) result = (result * square) % modulus;
    square = (square * square) % modulus;
    remaining >>= 1n;
  }
  return result;
}

/** RSASSA-PKCS1-v1_5 verification (RFC 8017 §8.2.2): rebuild the encoding and compare it whole. */
function verifyRsa(key: RsaPublicKey, signature: Uint8Array, data: Uint8Array): boolean {
  if (signature.length !== key.size) return false;
  const value = bytesToNumberBE(signature);
  if (value >= key.modulus) return false;
  const prefix = fromHex(DIGEST_INFO[key.hash]);
  const digest = HASHES[key.hash](data);
  const paddingLength = key.size - prefix.length - digest.length - 3;
  if (paddingLength < 8) return false;
  const expected = new Uint8Array(key.size);
  expected[1] = 1;
  expected.fill(0xff, 2, 2 + paddingLength);
  expected.set(prefix, 3 + paddingLength);
  expected.set(digest, 3 + paddingLength + prefix.length);
  const recovered = numberToBytesBE(modPow(value, key.exponent, key.modulus), key.size);
  return equalBytes(recovered, expected);
}

function derivedBytes(shared: Uint8Array, length: number | null): ArrayBuffer {
  if (length === null) return arrayBuffer(shared);
  if (length % 8 !== 0 || length > shared.length * 8) {
    throw operationError(`cannot derive ${length} bits`);
  }
  return arrayBuffer(shared.subarray(0, length / 8));
}

function aesKey(key: NobleCryptoKey, name: AesName, usage: string): Uint8Array {
  const material = usableMaterial(key, usage);
  if (material.kind !== "aes" || material.name !== name) {
    throw invalidAccess(`the key is not an ${name} key`);
  }
  return material.bytes;
}

function aesCounter(algorithm: unknown): Uint8Array {
  const length = param(algorithm, "length");
  if (length !== 128) throw notSupported(`AES-CTR with a ${String(length)}-bit counter`);
  const counter = bytes(param(algorithm, "counter"), "counter");
  if (counter.length !== 16) throw operationError("an AES-CTR counter is 16 bytes");
  return counter;
}

interface GcmParams {
  iv: Uint8Array;
  aad: Uint8Array | undefined;
}

function gcmParams(algorithm: unknown): GcmParams {
  const tagLength = param(algorithm, "tagLength");
  if (tagLength !== undefined && tagLength !== 128) {
    throw notSupported(`AES-GCM with a ${String(tagLength)}-bit tag`);
  }
  const additionalData = param(algorithm, "additionalData");
  return {
    iv: bytes(param(algorithm, "iv"), "iv"),
    aad: additionalData === undefined ? undefined : bytes(additionalData, "additionalData"),
  };
}

function generateX25519(extractable: boolean, usages: readonly string[]): NobleCryptoKeyPair {
  const secret = x25519.utils.randomSecretKey();
  const algorithm = { name: "X25519" };
  return {
    publicKey: createKey(
      { type: "public", extractable: true, algorithm, usages: [] },
      { kind: "x25519-public", bytes: x25519.getPublicKey(secret) },
    ),
    privateKey: createKey(
      { type: "private", extractable, algorithm, usages },
      { kind: "x25519-private", bytes: secret },
    ),
  };
}

function generateEcdh(
  curve: CurveName,
  extractable: boolean,
  usages: readonly string[],
): NobleCryptoKeyPair {
  const { curve: math } = CURVES[curve];
  const secret = math.utils.randomSecretKey();
  const algorithm = { name: "ECDH", namedCurve: curve };
  return {
    publicKey: createKey(
      { type: "public", extractable: true, algorithm, usages: [] },
      { kind: "ec-public", name: "ECDH", curve, point: math.getPublicKey(secret, false) },
    ),
    privateKey: createKey(
      { type: "private", extractable, algorithm, usages },
      { kind: "ec-private", curve, scalar: secret },
    ),
  };
}

function deriveShared(name: string, ours: KeyMaterial, theirs: KeyMaterial): Uint8Array {
  if (name === "X25519" && ours.kind === "x25519-private" && theirs.kind === "x25519-public") {
    try {
      return x25519.getSharedSecret(ours.bytes, theirs.bytes);
    } catch (error) {
      throw operationError(`X25519 failed: ${String(error)}`);
    }
  }
  if (
    name === "ECDH" &&
    ours.kind === "ec-private" &&
    theirs.kind === "ec-public" &&
    ours.curve === theirs.curve
  ) {
    // The compressed shared point is a 0x02 or 0x03 byte and then x, which is what ECDH derives.
    return CURVES[ours.curve].curve.getSharedSecret(ours.scalar, theirs.point, true).subarray(1);
  }
  throw invalidAccess(`the keys are not a ${name} pair`);
}

function verifyWith(
  algorithm: unknown,
  material: KeyMaterial,
  signature: Uint8Array,
  data: Uint8Array,
): boolean {
  const name = algorithmName(algorithm);
  if (name === "HMAC" && material.kind === "hmac") {
    return equalBytes(hmac(HASHES[material.hash], material.bytes, data), signature);
  }
  if (name === "Ed25519" && material.kind === "ed25519-public") {
    // noble throws on a malformed signature, which Web Crypto reports as not verifying.
    try {
      return ed25519.verify(signature, data, material.bytes, { zip215: false });
    } catch {
      return false;
    }
  }
  if (name === "ECDSA" && material.kind === "ec-public" && material.name === "ECDSA") {
    const { curve, size } = CURVES[material.curve];
    if (signature.length !== size * 2) return false;
    const digest = HASHES[hashName(param(algorithm, "hash"))](data);
    // Web Crypto accepts either s; noble refuses the high one unless told otherwise.
    try {
      return curve.verify(signature, digest, material.point, {
        prehash: false,
        lowS: false,
        format: "compact",
      });
    } catch {
      return false;
    }
  }
  if (name === "RSASSA-PKCS1-v1_5" && material.kind === "rsa-public") {
    return verifyRsa(material, signature, data);
  }
  throw notSupported(`verifying ${name} with this key`);
}

export function createNobleSubtleCrypto(): NobleSubtleCrypto {
  return {
    async digest(algorithm, data) {
      return arrayBuffer(HASHES[hashName(algorithm)](bytes(data, "data")));
    },

    async importKey(format, keyData, algorithm, extractable, usages) {
      const name = algorithmName(algorithm);
      let imported: ImportedKey;
      if (format === "jwk" && name === "RSASSA-PKCS1-v1_5") {
        imported = importRsaJwk(keyData, algorithm);
      } else if (format === "raw") {
        imported = importRaw(name, bytes(keyData, "key data"), algorithm);
      } else {
        throw notSupported(`${format} import of ${name}`);
      }
      const namedCurve =
        imported.material.kind === "ec-public" ? imported.material.curve : undefined;
      return createKey(
        {
          type: imported.type,
          extractable: imported.type === "public" || extractable,
          algorithm: namedCurve === undefined ? { name } : { name, namedCurve },
          usages,
        },
        imported.material,
      );
    },

    async generateKey(algorithm, extractable, usages) {
      const name = algorithmName(algorithm);
      if (name === "X25519") return generateX25519(extractable, usages);
      if (name === "ECDH") {
        return generateEcdh(curveName(param(algorithm, "namedCurve")), extractable, usages);
      }
      throw notSupported(`generating ${name} keys`);
    },

    async exportKey(format, key) {
      if (format !== "raw") throw notSupported(`${format} export`);
      if (!key.extractable) throw invalidAccess("the key is not extractable");
      const material = materialOf(key);
      switch (material.kind) {
        case "ec-public":
          return arrayBuffer(material.point);
        case "x25519-public":
        case "ed25519-public":
        case "aes":
        case "hmac":
          return arrayBuffer(material.bytes);
        default:
          throw notSupported(`raw export of a ${key.algorithm.name} ${key.type} key`);
      }
    },

    async deriveBits(algorithm, baseKey, length) {
      const peer = param(algorithm, "public");
      if (typeof peer !== "object" || peer === null) {
        throw new TypeError("deriveBits needs the peer's public key");
      }
      const shared = deriveShared(
        algorithmName(algorithm),
        usableMaterial(baseKey, "deriveBits"),
        materialOf(peer),
      );
      return derivedBytes(shared, length);
    },

    async sign(algorithm, key, data) {
      const name = algorithmName(algorithm);
      const material = usableMaterial(key, "sign");
      if (name !== "HMAC" || material.kind !== "hmac") throw notSupported(`signing with ${name}`);
      return arrayBuffer(hmac(HASHES[material.hash], material.bytes, bytes(data, "data")));
    },

    async verify(algorithm, key, signature, data) {
      return verifyWith(
        algorithm,
        usableMaterial(key, "verify"),
        bytes(signature, "signature"),
        bytes(data, "data"),
      );
    },

    async encrypt(algorithm, key, data) {
      const name = algorithmName(algorithm);
      const plain = bytes(data, "data");
      if (name === "AES-GCM") {
        const { iv, aad } = gcmParams(algorithm);
        return arrayBuffer(gcm(aesKey(key, name, "encrypt"), iv, aad).encrypt(plain));
      }
      if (name === "AES-CTR") {
        return arrayBuffer(ctr(aesKey(key, name, "encrypt"), aesCounter(algorithm)).encrypt(plain));
      }
      throw notSupported(`encrypting with ${name}`);
    },

    async decrypt(algorithm, key, data) {
      const name = algorithmName(algorithm);
      const sealed = bytes(data, "data");
      if (name === "AES-GCM") {
        const { iv, aad } = gcmParams(algorithm);
        const cipher = gcm(aesKey(key, name, "decrypt"), iv, aad);
        try {
          return arrayBuffer(cipher.decrypt(sealed));
        } catch {
          throw operationError("the AES-GCM tag does not match");
        }
      }
      if (name === "AES-CTR") {
        return arrayBuffer(
          ctr(aesKey(key, name, "decrypt"), aesCounter(algorithm)).decrypt(sealed),
        );
      }
      throw notSupported(`decrypting with ${name}`);
    },
  };
}

/** Gives `target.crypto` a `subtle` when the runtime has none, as Hermes does not. */
export function installSubtleCrypto(target: { crypto: object }): void {
  if (Reflect.get(target.crypto, "subtle") !== undefined) return;
  Object.defineProperty(target.crypto, "subtle", {
    value: createNobleSubtleCrypto(),
    configurable: true,
    enumerable: true,
  });
}
