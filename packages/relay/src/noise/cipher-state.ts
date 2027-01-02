import { chacha20poly1305 } from "@noble/ciphers/chacha.js";

/** Noise spec §5.1 CipherState for ChaChaPoly. Nonce is 4 zero bytes then 64-bit little-endian n. */

export const NOISE_TAG_BYTES = 16;
export const NOISE_MAX_MESSAGE_BYTES = 65535;
const UINT32_MAX = 0xffff_ffff;

interface NativeCipher {
  setAAD(buffer: Uint8Array): void;
  update(data: Uint8Array): Uint8Array;
  final(): Uint8Array;
  getAuthTag(): Uint8Array;
}

interface NativeDecipher {
  setAAD(buffer: Uint8Array): void;
  setAuthTag(tag: Uint8Array): void;
  update(data: Uint8Array): Uint8Array;
  final(): Uint8Array;
}

interface NativeCrypto {
  createCipheriv(
    algorithm: string,
    key: Uint8Array,
    iv: Uint8Array,
    options: { authTagLength: number },
  ): NativeCipher;
  createDecipheriv(
    algorithm: string,
    key: Uint8Array,
    iv: Uint8Array,
    options: { authTagLength: number },
  ): NativeDecipher;
}

const NATIVE_CRYPTO: NativeCrypto | undefined = (() => {
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } })
      .process;
    if (typeof proc?.getBuiltinModule !== "function") return undefined;
    const mod = proc.getBuiltinModule("node:crypto") as Partial<NativeCrypto> | undefined;
    if (
      !mod ||
      typeof mod.createCipheriv !== "function" ||
      typeof mod.createDecipheriv !== "function"
    ) {
      return undefined;
    }
    // Verify chacha20-poly1305 is supported (e.g. Bun exposes node:crypto without this cipher).
    const probeKey = new Uint8Array(32);
    const probeNonce = new Uint8Array(12);
    const probeEmpty = new Uint8Array(0);
    const cipher = mod.createCipheriv("chacha20-poly1305", probeKey, probeNonce, {
      authTagLength: NOISE_TAG_BYTES,
    });
    cipher.setAAD(probeEmpty);
    cipher.update(probeEmpty);
    cipher.final();
    const tag = cipher.getAuthTag();
    const decipher = mod.createDecipheriv("chacha20-poly1305", probeKey, probeNonce, {
      authTagLength: NOISE_TAG_BYTES,
    });
    decipher.setAuthTag(tag);
    decipher.setAAD(probeEmpty);
    decipher.update(probeEmpty);
    decipher.final();
    return mod as NativeCrypto;
  } catch {
    return undefined;
  }
})();

export class NoiseProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoiseProtocolError";
  }
}

export class CipherState {
  private k: Uint8Array | null = null;
  private nLo = 0;
  private nHi = 0;
  private readonly nonceBuf = new Uint8Array(12);
  private readonly nonceView = new DataView(this.nonceBuf.buffer);

  initializeKey(key: Uint8Array | null, nonce = 0n): void {
    this.k = key;
    if (nonce === 0n) {
      this.nLo = 0;
      this.nHi = 0;
    } else {
      this.nLo = Number(nonce & 0xffff_ffffn);
      this.nHi = Number((nonce >> 32n) & 0xffff_ffffn);
    }
    this.nonceBuf[0] = 0;
    this.nonceBuf[1] = 0;
    this.nonceBuf[2] = 0;
    this.nonceBuf[3] = 0;
    this.nonceView.setUint32(4, this.nLo, true);
    this.nonceView.setUint32(8, this.nHi, true);
  }

  hasKey(): boolean {
    return this.k !== null;
  }

  nonce(): bigint {
    return (BigInt(this.nHi) << 32n) | BigInt(this.nLo);
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array, output?: Uint8Array): Uint8Array {
    if (this.k === null) return plaintext;
    if (this.nLo === UINT32_MAX && this.nHi === UINT32_MAX) {
      throw new NoiseProtocolError("nonce exhausted");
    }
    // Advance synchronously in finally so concurrent senders never share a nonce,
    // while allowing encryption to read the reused 12-byte nonce buffer in place.
    try {
      if (NATIVE_CRYPTO) {
        return nativeEncrypt(NATIVE_CRYPTO, this.k, this.nonceBuf, ad, plaintext, output);
      }
      return chacha20poly1305(this.k, this.nonceBuf, ad).encrypt(plaintext, output);
    } finally {
      this.advanceNonce();
    }
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array, output?: Uint8Array): Uint8Array {
    if (this.k === null) return ciphertext;
    if (this.nLo === UINT32_MAX && this.nHi === UINT32_MAX) {
      throw new NoiseProtocolError("nonce exhausted");
    }
    let plaintext: Uint8Array;
    try {
      if (NATIVE_CRYPTO) {
        plaintext = nativeDecrypt(NATIVE_CRYPTO, this.k, this.nonceBuf, ad, ciphertext, output);
      } else {
        plaintext = chacha20poly1305(this.k, this.nonceBuf, ad).decrypt(ciphertext, output);
      }
    } catch {
      throw new NoiseProtocolError("authentication failed");
    }
    // Only a successful authentication advances the receive counter.
    this.advanceNonce();
    return plaintext;
  }

  private advanceNonce(): void {
    if (this.nLo === UINT32_MAX) {
      this.nLo = 0;
      this.nHi = (this.nHi + 1) >>> 0;
      this.nonceView.setUint32(4, 0, true);
      this.nonceView.setUint32(8, this.nHi, true);
    } else {
      this.nLo += 1;
      this.nonceView.setUint32(4, this.nLo, true);
    }
  }

  clear(): void {
    this.k?.fill(0);
    this.k = null;
    this.nLo = UINT32_MAX;
    this.nHi = UINT32_MAX;
    this.nonceBuf.fill(0);
  }
}

function nativeEncrypt(
  crypto: NativeCrypto,
  key: Uint8Array,
  nonce: Uint8Array,
  ad: Uint8Array,
  plaintext: Uint8Array,
  output?: Uint8Array,
): Uint8Array {
  const cipher = crypto.createCipheriv("chacha20-poly1305", key, nonce, {
    authTagLength: NOISE_TAG_BYTES,
  });
  if (ad.byteLength > 0) cipher.setAAD(ad);
  const encrypted = cipher.update(plaintext);
  cipher.final();
  const tag = cipher.getAuthTag();
  const expectedLength = plaintext.byteLength + NOISE_TAG_BYTES;
  const out = output ?? new Uint8Array(expectedLength);
  if (out.byteLength !== expectedLength) {
    throw new RangeError(
      `invalid output length: expected ${expectedLength}, got ${out.byteLength}`,
    );
  }
  out.set(encrypted, 0);
  out.set(tag, encrypted.byteLength);
  return out;
}

function nativeDecrypt(
  crypto: NativeCrypto,
  key: Uint8Array,
  nonce: Uint8Array,
  ad: Uint8Array,
  ciphertext: Uint8Array,
  output?: Uint8Array,
): Uint8Array {
  if (ciphertext.byteLength < NOISE_TAG_BYTES) {
    throw new Error("ciphertext too short");
  }
  const bodyLength = ciphertext.byteLength - NOISE_TAG_BYTES;
  const decipher = crypto.createDecipheriv("chacha20-poly1305", key, nonce, {
    authTagLength: NOISE_TAG_BYTES,
  });
  decipher.setAuthTag(ciphertext.subarray(bodyLength));
  if (ad.byteLength > 0) decipher.setAAD(ad);
  const plaintext = decipher.update(ciphertext.subarray(0, bodyLength));
  decipher.final();
  if (output !== undefined) {
    if (output.byteLength !== bodyLength) {
      throw new RangeError(
        `invalid output length: expected ${bodyLength}, got ${output.byteLength}`,
      );
    }
    output.set(plaintext, 0);
    return output;
  }
  return new Uint8Array(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
}
