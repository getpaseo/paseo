import { describe, it, expect } from "vitest";
import {
  generateKeyPair,
  exportPublicKey,
  importPublicKey,
  deriveSharedKey,
  encrypt,
  decrypt,
} from "./crypto.js";

function decryptText(sharedKey: Uint8Array, ciphertext: ArrayBuffer): string {
  return new TextDecoder().decode(decrypt(sharedKey, ciphertext));
}

function bytesFromHex(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16));
}

describe("crypto", () => {
  describe("generateKeyPair", () => {
    it("generates a valid keypair", () => {
      const keypair = generateKeyPair();
      expect(keypair.secretKey).toBeDefined();
      expect(keypair.publicKey).toBeDefined();
    });
  });

  describe("exportPublicKey / importPublicKey", () => {
    it("roundtrips public key through base64", () => {
      const keypair = generateKeyPair();
      const exported = exportPublicKey(keypair.publicKey);

      expect(typeof exported).toBe("string");
      expect(exported.length).toBeGreaterThan(0);

      const imported = importPublicKey(exported);
      expect(imported).toBeDefined();

      // Re-export should match
      const reExported = exportPublicKey(imported);
      expect(reExported).toBe(exported);
    });

    it.each([
      ["malformed", "!".repeat(43) + "="],
      ["noncanonical", `${"A".repeat(42)}B=`],
    ])("rejects %s base64", (_description, encoded) => {
      expect(importPublicKey.bind(null, encoded)).toThrowError("Invalid public key encoding");
    });

    it.each([
      ["short", new Uint8Array(31)],
      ["oversized", new Uint8Array(33)],
    ])("rejects a %s decoded key", (_description, key) => {
      expect(importPublicKey.bind(null, Buffer.from(key).toString("base64"))).toThrowError(
        "Invalid public key length (expected 32)",
      );
    });
  });

  describe("deriveSharedKey", () => {
    it("derives the same key on both sides", () => {
      // Simulate daemon and client
      const daemonKeyPair = generateKeyPair();
      const clientKeyPair = generateKeyPair();

      // Export public keys (what would go over the wire)
      const daemonPubKeyB64 = exportPublicKey(daemonKeyPair.publicKey);
      const clientPubKeyB64 = exportPublicKey(clientKeyPair.publicKey);

      // Import peer's public key
      const daemonSeesClientPubKey = importPublicKey(clientPubKeyB64);
      const clientSeesDaemonPubKey = importPublicKey(daemonPubKeyB64);

      // Derive shared keys
      const daemonSharedKey = deriveSharedKey(daemonKeyPair.secretKey, daemonSeesClientPubKey);
      const clientSharedKey = deriveSharedKey(clientKeyPair.secretKey, clientSeesDaemonPubKey);

      // Both should derive the same key - test by encrypting with one, decrypting with other
      const testMessage = "Hello, encrypted world!";
      const encrypted = encrypt(daemonSharedKey, testMessage);
      const decrypted = decryptText(clientSharedKey, encrypted);

      expect(decrypted).toBe(testMessage);
    });

    // Unsupported peer public keys.
    it.each([
      ["unsupported key 1", "00".repeat(32)],
      ["unsupported key 2", `01${"00".repeat(31)}`],
      ["unsupported key 3", "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800"],
      ["unsupported key 4", "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157"],
      ["unsupported key 5", `ec${"ff".repeat(30)}7f`],
      ["unsupported key 6", `ed${"ff".repeat(30)}7f`],
      ["unsupported key 7", `ee${"ff".repeat(30)}7f`],
    ])("rejects the %s peer public key", (_description, publicKeyHex) => {
      const { secretKey } = generateKeyPair();

      expect(deriveSharedKey.bind(null, secretKey, bytesFromHex(publicKeyHex))).toThrowError(
        "Invalid peer public key",
      );
    });

    it.each([
      ["short", new Uint8Array(31)],
      ["oversized", new Uint8Array(33)],
    ])("rejects a %s peer public key", (_description, publicKey) => {
      const { secretKey } = generateKeyPair();

      expect(deriveSharedKey.bind(null, secretKey, publicKey)).toThrowError(
        "Invalid peer public key length (expected 32)",
      );
    });
  });

  describe("encrypt / decrypt", () => {
    it("roundtrips a string message", () => {
      const daemonKeyPair = generateKeyPair();
      const clientKeyPair = generateKeyPair();
      const sharedKey = deriveSharedKey(daemonKeyPair.secretKey, clientKeyPair.publicKey);

      const plaintext = "Test message with unicode: 你好世界 🎉";
      const ciphertext = encrypt(sharedKey, plaintext);

      expect(ciphertext).toBeInstanceOf(ArrayBuffer);
      expect(ciphertext.byteLength).toBeGreaterThan(plaintext.length);

      const decrypted = decryptText(sharedKey, ciphertext);
      expect(decrypted).toBe(plaintext);
    });

    it("roundtrips binary data", () => {
      const daemonKeyPair = generateKeyPair();
      const clientKeyPair = generateKeyPair();
      const sharedKey = deriveSharedKey(daemonKeyPair.secretKey, clientKeyPair.publicKey);

      const binary = new Uint8Array([0, 1, 2, 255, 254, 253]);
      const ciphertext = encrypt(sharedKey, binary.buffer);

      const decrypted = decrypt(sharedKey, ciphertext);
      expect(new Uint8Array(decrypted as ArrayBuffer)).toEqual(binary);
    });

    it("fails to decrypt with wrong key", () => {
      const keypair1 = generateKeyPair();
      const keypair2 = generateKeyPair();
      const keypair3 = generateKeyPair();

      const correctKey = deriveSharedKey(keypair1.secretKey, keypair2.publicKey);
      const wrongKey = deriveSharedKey(keypair1.secretKey, keypair3.publicKey);

      const ciphertext = encrypt(correctKey, "secret");

      const tryDecrypt = () => decrypt(wrongKey, ciphertext);
      expect(tryDecrypt).toThrow();
    });

    it("produces different ciphertext for same plaintext (random IV)", () => {
      const keypair1 = generateKeyPair();
      const keypair2 = generateKeyPair();
      const sharedKey = deriveSharedKey(keypair1.secretKey, keypair2.publicKey);

      const plaintext = "Same message";
      const ciphertext1 = encrypt(sharedKey, plaintext);
      const ciphertext2 = encrypt(sharedKey, plaintext);

      // Should be different due to random IV
      const arr1 = new Uint8Array(ciphertext1);
      const arr2 = new Uint8Array(ciphertext2);
      expect(arr1).not.toEqual(arr2);

      // But both should decrypt to same plaintext
      expect(decryptText(sharedKey, ciphertext1)).toBe(plaintext);
      expect(decryptText(sharedKey, ciphertext2)).toBe(plaintext);
    });

    it("does not mutate ciphertext input and returns an owned detached plaintext buffer", () => {
      const keypair1 = generateKeyPair();
      const keypair2 = generateKeyPair();
      const sharedKey = deriveSharedKey(keypair1.secretKey, keypair2.publicKey);

      const originalPlaintext = new Uint8Array(1024);
      for (let i = 0; i < originalPlaintext.length; i += 1) {
        originalPlaintext[i] = (i * 29 + 7) & 0xff;
      }

      const ciphertext = encrypt(sharedKey, originalPlaintext.buffer);
      const ciphertextSnapshot = new Uint8Array(ciphertext.slice(0));

      const decrypted = decrypt(sharedKey, ciphertext);
      expect(new Uint8Array(ciphertext)).toEqual(ciphertextSnapshot);
      expect(new Uint8Array(decrypted)).toEqual(originalPlaintext);

      // Mutating input ciphertext afterwards must not affect decrypted output.
      new Uint8Array(ciphertext).fill(0);
      expect(new Uint8Array(decrypted)).toEqual(originalPlaintext);
    });
  });

  describe("full handshake simulation", () => {
    it("simulates complete daemon<->client key exchange", () => {
      // === DAEMON SIDE (generates session) ===
      const daemonKeyPair = generateKeyPair();
      const daemonPubKeyB64 = exportPublicKey(daemonKeyPair.publicKey);

      // QR code would contain: { serverId, daemonPubKeyB64, relay: { endpoint } }

      // === CLIENT SIDE (scans QR) ===
      const clientKeyPair = generateKeyPair();
      const clientPubKeyB64 = exportPublicKey(clientKeyPair.publicKey);

      // Client imports daemon's public key from QR
      const daemonPubKeyOnClient = importPublicKey(daemonPubKeyB64);

      // Client derives shared key
      const clientSharedKey = deriveSharedKey(clientKeyPair.secretKey, daemonPubKeyOnClient);

      // Client sends hello: { type: "hello", key: clientPubKeyB64 }

      // === DAEMON SIDE (receives hello) ===
      // Daemon imports client's public key from hello message
      const clientPubKeyOnDaemon = importPublicKey(clientPubKeyB64);

      // Daemon derives shared key
      const daemonSharedKey = deriveSharedKey(daemonKeyPair.secretKey, clientPubKeyOnDaemon);

      // === VERIFY BOTH HAVE SAME KEY ===
      const testFromDaemon = "Message from daemon";
      const testFromClient = "Message from client";

      // Daemon encrypts, client decrypts
      const encryptedFromDaemon = encrypt(daemonSharedKey, testFromDaemon);
      expect(decryptText(clientSharedKey, encryptedFromDaemon)).toBe(testFromDaemon);

      // Client encrypts, daemon decrypts
      const encryptedFromClient = encrypt(clientSharedKey, testFromClient);
      expect(decryptText(daemonSharedKey, encryptedFromClient)).toBe(testFromClient);
    });
  });
});
