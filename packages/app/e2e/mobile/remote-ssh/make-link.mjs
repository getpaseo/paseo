// What the iOS Remote SSH check needs from an sshd on this machine: a login key for the app,
// its authorized_keys line limited to the daemon's port, the same key as an OpenSSH file for
// checking the tunnel from here, and the #ssh= link that hands the app all of it.
//
// node packages/app/e2e/mobile/remote-ssh/make-link.mjs <dir> <user> <ssh port> <daemon port>
//
// Reads <dir>/host_ed25519.pub and $PASEO_PASSWORD; writes <dir>/authorized_keys,
// <dir>/login_key and <dir>/link.txt.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildSshConnectionLink } from "@getpaseo/protocol/ssh-transport";

const [, , dir, user, sshPort, daemonPort] = process.argv;
assert(
  dir && user && sshPort && daemonPort,
  "usage: make-link.mjs <dir> <user> <ssh port> <daemon port>",
);
const password = process.env.PASEO_PASSWORD;
assert(password, "Set PASEO_PASSWORD to the daemon's password");

function sshString(value) {
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const seed = Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url");
const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
const blob = Buffer.concat([sshString("ssh-ed25519"), sshString(raw)]);
const publicLine = `ssh-ed25519 ${blob.toString("base64")}`;

// PROTOCOL.key, unencrypted, so `ssh -i` can use the same key as the app.
const check = randomBytes(4);
const secret = Buffer.concat([
  check,
  check,
  sshString("ssh-ed25519"),
  sshString(raw),
  sshString(Buffer.concat([seed, raw])),
  sshString("paseo-ios-ci"),
]);
const padding = Buffer.from(
  Array.from({ length: (8 - (secret.length % 8)) % 8 }, (_, index) => index + 1),
);
const body = Buffer.concat([
  Buffer.from("openssh-key-v1\0"),
  sshString("none"),
  sshString("none"),
  sshString(""),
  Buffer.from([0, 0, 0, 1]),
  sshString(blob),
  sshString(Buffer.concat([secret, padding])),
]).toString("base64");
writeFileSync(
  join(dir, "login_key"),
  [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    ...body.match(/.{1,70}/g),
    "-----END OPENSSH PRIVATE KEY-----",
    "",
  ].join("\n"),
  { mode: 0o600 },
);

writeFileSync(
  join(dir, "authorized_keys"),
  `restrict,port-forwarding,permitopen="127.0.0.1:${daemonPort}",command="false" ${publicLine} paseo-ios-ci\n`,
  { mode: 0o600 },
);

const [type, base64] = readFileSync(join(dir, "host_ed25519.pub"), "utf8").trim().split(" ");
// The app opens paseo:// links itself; the fragment is all it reads.
const link = buildSshConnectionLink(
  {
    target: { host: `${user}@127.0.0.1`, sshPort: Number(sshPort), daemonPort: Number(daemonPort) },
    hostKey: { type, base64 },
    password,
    privateKey: { type: "ssh-ed25519", seed: seed.toString("base64url") },
  },
  "paseo://",
);
writeFileSync(join(dir, "link.txt"), link);
console.log(`Login key ${publicLine}`);
