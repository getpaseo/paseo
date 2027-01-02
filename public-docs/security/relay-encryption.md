---
title: Relay encryption
description: How Paseo encrypts remote relay sessions end to end with Noise NK, prevents replay and downgrade attacks, and limits what the relay server can observe.
nav: Relay encryption
order: 81
category: Security & Privacy
---

# Relay encryption

When a Paseo client cannot reach your daemon directly over a LAN, VPN, or SSH tunnel, both sides meet through the [remote access](/docs/server/remote-access) relay server. The relay is designed to be untrusted. Every application message between your client and daemon is encrypted and authenticated end to end, so a compromised relay cannot read your code, modify commands, forge replies, or replay old traffic.

The official relay is the open-source Elixir service at [getpaseo/paseo-relay](https://github.com/getpaseo/paseo-relay). Local daemon trust boundaries, `$PASEO_HOME` secret protection, and DNS rebinding checks are covered in the [Security overview](/docs/security).

## Cryptographic primitives

Updated daemons and clients secure every relay session with the Noise Protocol Framework (revision 34):

| Component            | Specification                                                           |
| -------------------- | ----------------------------------------------------------------------- |
| Handshake pattern    | `Noise_NK_25519_ChaChaPoly_SHA256`                                      |
| Key agreement        | X25519 (`@noble/curves`)                                                |
| Authenticated cipher | ChaCha20-Poly1305 AEAD, 16-byte authentication tag (`@noble/ciphers`)   |
| Hash and KDF         | SHA-256 and HKDF-SHA256 (`@noble/hashes`)                               |
| Protocol prologue    | ASCII bytes `"paseo-relay-e2ee/1"`                                      |
| Daemon static key    | Persistent X25519 keypair in `$PASEO_HOME/daemon-keypair.json` (`0600`) |
| Key fingerprint      | `sha256:<hex>` of the daemon static public key                          |

On first run, the daemon generates its persistent X25519 static keypair and writes it to `$PASEO_HOME/daemon-keypair.json` with mode `0600` on POSIX systems. Relay encryption uses no other daemon key.

## Key exchange via URL fragments

Pairing distributes the daemon's static public key out of band via a QR code or pairing link:

```text
https://app.paseo.sh/#offer=<base64url>
```

The base64url payload is a `ConnectionOfferV2` object containing `serverId`, `daemonPublicKeyB64`, `relay`, and `minimumSecurityMode`.

Browsers never include URL fragments (`#...`) in HTTP requests. When you open a pairing link, the static page at `app.paseo.sh` loads in your browser and client-side code reads `#offer=...` locally. Neither `app.paseo.sh` nor the relay server ever receives the daemon's public key from the link.

Each saved host in the app pins one daemon public key. If you open a pairing link for an existing host carrying a different key, the app displays a **Host identity changed** warning showing both the saved `sha256:<hex>` fingerprint and the new fingerprint. Replacing the identity clears the saved password for that host so a password saved for one daemon is never sent to another.

Treat the pairing link and QR code like a secret. To require additional proof beyond holding the link, configure a [daemon password](/docs/server/access-and-permissions#daemon-password) or enable [access control](/docs/server/access-and-permissions#access-control).

## Handshake flow

The daemon ignores all application commands until the cryptographic handshake completes:

1. **Client hello (`-> e, es`)**: The client generates a fresh ephemeral X25519 keypair, mixes the daemon's known static public key, and sends Noise message 1 inside an `e2ee_hello` frame. The encrypted Noise payload offers the 2-byte parameter list `[0x01, 0x01]` (protocol version `0x01` and the `binaryCiphertext` flag).
2. **Daemon ready (`<- e, ee`)**: The daemon generates its own fresh ephemeral X25519 keypair for this connection, completes the `ee` exchange, and replies with Noise message 2 inside an `e2ee_ready` frame containing the selected parameters.
3. **Key split and zeroing**: Both peers derive separate send and receive ChaCha20-Poly1305 cipher states via HKDF-SHA256 and zero ephemeral handshake secrets immediately on split.
4. **Application authentication**: Only after the encrypted channel is established does the client send application messages, including any optional daemon password or Ed25519 device authentication proof (`paseo-device-auth/1`).

Because the daemon contributes a fresh ephemeral key to every connection, an attacker who records an entire previous session cannot replay that transcript into a new session, even after the daemon restarts.

## Replay protection and record framing

After the handshake splits into transport keys, every application text or binary frame is split into authenticated chunks:

- **Monotonic nonces**: Each direction maintains a strictly monotonic 64-bit little-endian nonce counter (maximum `2^64 - 1`, never wrapped). The sender reserves its next nonce synchronously before any async write. The receiver increments its expected nonce only after AEAD tag verification succeeds.
- **Chunk layout**: Each chunk carries up to `65,513` bytes of plaintext payload plus 24 bytes of framing and AEAD overhead: a 6-byte encrypted chunk header (frame kind, first/last flags, and total logical length), a 16-byte Poly1305 tag, and a 2-byte big-endian ciphertext length prefix.
- **Pre-allocation checks**: The receiver verifies declared wire lengths against actual received bytes before allocating reassembly buffers, up to a 32 MiB maximum relay message size.
- **Fail-closed termination**: Any bad Poly1305 tag, duplicate nonce, reordered chunk, reflected frame, or malformed header closes the channel immediately without delivering partial plaintext. The daemon closes with WebSocket code `1008` (handshake rejection or mismatch) or `1011` (record error). The client closes with `4002` (downgrade detected) or `4003` (record error).

## What the relay can and cannot see

| Data category                                        | Visible to relay | Notes                                                                |
| ---------------------------------------------------- | ---------------- | -------------------------------------------------------------------- |
| Source IP addresses and connection timestamps        | Yes              | Required for TCP and WebSocket routing                               |
| Routing `serverId` and session pairing lifetime      | Yes              | Used to match daemon and client sockets                              |
| Packet timing and ciphertext sizes                   | Yes              | Compressed frame lengths remain observable when `frame_codecs` runs  |
| Plaintext `e2ee_hello` and `e2ee_ready` envelopes    | Yes              | Contain ephemeral public keys and handshake messages only            |
| Prompts, responses, code, diffs, and file contents   | No               | Encrypted end to end with ChaCha20-Poly1305                          |
| Terminal input and PTY output                        | No               | Encrypted inside authenticated binary chunks                         |
| Daemon passwords and Ed25519 device auth proofs      | No               | Sent inside the encrypted application channel after handshake        |
| Daemon static public key and session encryption keys | No               | Distributed via `#offer=...` fragment and derived locally via X25519 |

## Enforcement and legacy fallback

Earlier Paseo versions used a legacy TweetNaCl construction (Curve25519 + XSalsa20-Poly1305 `box` with random nonces), which lacked replay protection.

Current daemons enforce Noise `NK` by default via `daemon.relay.requireProtectedSecurity`:

- **Default (`true`)**: The daemon rejects legacy relay handshakes with close code `1008` (`protected endpoint security required`) and includes `minimumSecurityMode: "protected"` in pairing offers.
- **Downgrade prevention**: Clients pin `minimumSecurityMode: "protected"` to the daemon public key after the first protected handshake (or when the pairing offer includes it), so pinned clients reject a legacy handshake before sending application `hello` credentials. Every updated daemon also advertises `server_info.features.relayProtectedSecurity: true` after processing `hello`: if an unpinned client lands in legacy mode against a daemon advertising that capability, the client closes immediately with code `4002` before marking itself connected, restoring subscriptions, or flushing queued commands.
- **Live reload**: Toggling `daemon.relay.requireProtectedSecurity` in `config.json` and running `paseo daemon reload` applies immediately to all new relay admissions without restarting.

### Temporarily allowing legacy clients

If you must connect an older Paseo client while upgrading, you can opt out temporarily in `$PASEO_HOME/config.json`:

```json
{
  "daemon": {
    "relay": {
      "requireProtectedSecurity": false
    }
  }
}
```

Apply the change with `paseo daemon reload`. While `requireProtectedSecurity` is `false`, a recorded legacy session transcript can be replayed against the daemon. Once all clients are updated, set the flag back to `true`, reload configuration, and restart the daemon (or disconnect existing legacy sessions) so every active session requires Noise `NK`.
