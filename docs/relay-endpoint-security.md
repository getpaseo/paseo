# Relay endpoint security

The relay is untrusted, so the client and daemon secure the session themselves. The threat model is in [SECURITY.md](../SECURITY.md).

## Two modes

`legacy` is NaCl `box` with no replay protection ([#359](https://github.com/getpaseo/paseo/issues/359)). `protected` is `Noise_NK_25519_ChaChaPoly_SHA256`.

One module, `packages/relay/src/secure-channel.ts`, owns both. Callers never branch on the construction.

The Noise implementation in `packages/relay/src/noise/` is our own. Changes must pass the vendored third-party vectors.

## Noise mapping

- The daemon's static key is the X25519 key in `daemon-keypair.json`, which pairing already distributes. The daemon's Ed25519 signing key plays no part in Relay encryption.
- The two handshake messages ride inside `e2ee_hello` and `e2ee_ready`, under `protected`. The hello keeps a separate legacy `key` so that an old daemon can still answer.
- The prologue is `paseo-relay-e2ee/1`.
- The offered and selected parameters are two bytes: `[0x01 version][flags]`. Flag bit 0 is `binaryCiphertext`.

## Trust rules

- The handshake does not authenticate the outer JSON, the relay URL or session credentials. Send credentials only after the daemon is verified.
- A failed protected attempt never falls back to legacy.
- The client's protected pin follows the daemon's identity, not the relay address. Connection failures never clear it.

## Gotchas

- The daemon's `1008` refusal never reaches the client, because relays replace daemon-side close codes. Only the client's own `4002` is detectable.
- Act on the close code the E2EE transport reports. The channel's error callback fires earlier, and reconnecting from it starts before the code is known.
- `daemon.relay.requireProtectedSecurity` defaults to `true` and is checked at admission. Turning it on does not close legacy sessions that are already connected.
- While it is `false`, a recorded legacy session can be replayed to the daemon. Client pinning does not prevent that.
