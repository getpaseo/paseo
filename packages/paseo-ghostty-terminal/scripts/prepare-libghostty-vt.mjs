// Prepares the official libghostty-vt for one Rust target and prints the
// directory that holds its `include/` and `lib/libghostty-vt.a`.
//
//   node prepare-libghostty-vt.mjs <rust target triple>
//
// Everything downloaded is checked against the SHA-256 in ../VERSION. Ghostty
// artifacts must also carry a valid minisign signature. Results are cached
// outside the repository, keyed by everything that can change them.
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const versionFile = readFileSync(new URL("../VERSION", import.meta.url));
const pin = JSON.parse(versionFile);

// Paseo's GPUI host builds for this macOS version, so the archive must not
// require anything newer.
const MACOS_DEPLOYMENT_TARGET = "15.0";
const MACOS_ARCHS = { "aarch64-apple-darwin": "arm64", "x86_64-apple-darwin": "x86_64" };
const LINUX_TARGET = "x86_64-unknown-linux-gnu";

const target = process.argv[2];
const cacheRoot =
  process.env.PASEO_GHOSTTY_CACHE_DIR ??
  join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "paseo-ghostty-vt");

function run(command, args, options = {}) {
  // Build output goes to stderr: stdout carries only the result.
  return execFileSync(command, args, { stdio: ["ignore", 2, 2], ...options });
}

function capture(command, args) {
  return execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// Builds `destination` in a private directory and renames it into place, so a
// directory that exists is complete even when builds race or get interrupted.
async function cachedDirectory(destination, build) {
  if (existsSync(destination)) return destination;
  mkdirSync(cacheRoot, { recursive: true });
  const scratch = mkdtempSync(join(cacheRoot, "tmp-"));
  try {
    const output = join(scratch, "output");
    mkdirSync(output);
    await build(output, scratch);
    try {
      renameSync(output, destination);
    } catch (error) {
      if (!existsSync(destination)) throw error;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return destination;
}

async function fetchBytes(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Downloading ${url} failed: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function download(url, expectedSha256, directory) {
  const bytes = await fetchBytes(url);
  const actual = sha256(bytes);
  if (actual !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`);
  }
  const file = join(directory, url.slice(url.lastIndexOf("/") + 1));
  writeFileSync(file, bytes);
  return file;
}

// Minisign's prehashed format: Ed25519 over the file's BLAKE2b-512 digest, plus
// a second signature that covers the trusted comment.
function verifyMinisign(file, signatureFile) {
  const publicKey = Buffer.from(pin.minisignPublicKey, "base64");
  const lines = signatureFile.toString("utf8").split("\n");
  const signature = Buffer.from(lines[1] ?? "", "base64");
  const comment = (lines[2] ?? "").replace(/^trusted comment: /, "");
  const commentSignature = Buffer.from(lines[3] ?? "", "base64");
  if (
    signature.subarray(0, 2).toString() !== "ED" ||
    !signature.subarray(2, 10).equals(publicKey.subarray(2, 10))
  ) {
    throw new Error(`${file} was not signed with the pinned minisign key`);
  }
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), publicKey.subarray(10)]),
    format: "der",
    type: "spki",
  });
  const digest = createHash("blake2b512").update(readFileSync(file)).digest();
  const signed = signature.subarray(10);
  if (
    !verify(null, digest, key, signed) ||
    !verify(null, Buffer.concat([signed, Buffer.from(comment)]), key, commentSignature)
  ) {
    throw new Error(`Invalid minisign signature for ${file}`);
  }
}

// Downloads, verifies and unpacks one Ghostty artifact into its own directory.
async function unpackArtifact(name, scratch) {
  const artifact = pin.artifacts[name];
  const url = `${pin.releaseUrl}/${artifact.file}`;
  const archive = await download(url, artifact.sha256, scratch);
  verifyMinisign(archive, await fetchBytes(`${url}.minisig`));
  const directory = join(scratch, name);
  mkdirSync(directory);
  run("tar", ["-xf", archive, "-C", directory]);
  return directory;
}

function zigVersionOf(command) {
  try {
    return capture(command, ["version"]).trim();
  } catch {
    return null;
  }
}

// `ZIG`, then `zig` on PATH, then the pinned official release.
function findZig() {
  const series = pin.zig.version.split(".").slice(0, 2).join(".");
  const isUsable = (version) => version?.startsWith(`${series}.`);

  if (process.env.ZIG) {
    const version = zigVersionOf(process.env.ZIG);
    if (!isUsable(version)) {
      throw new Error(`ZIG must be Zig ${series}.x, got ${version ?? "nothing"}`);
    }
    return { version, resolve: async () => process.env.ZIG };
  }

  const installed = zigVersionOf("zig");
  if (isUsable(installed)) return { version: installed, resolve: async () => "zig" };

  const release = pin.zig["x86_64-linux"];
  const directory = join(cacheRoot, `zig-${release.sha256.slice(0, 16)}`);
  return {
    version: pin.zig.version,
    resolve: async () => {
      await cachedDirectory(directory, async (output, scratch) => {
        const archive = await download(release.url, release.sha256, scratch);
        run("tar", ["-xf", archive, "-C", output, "--strip-components=1"]);
      });
      return join(directory, "zig");
    },
  };
}

async function buildFromSource(zig, output, scratch) {
  const compiler = await zig.resolve();
  const source = await unpackArtifact("source", scratch);
  const dependencies = await unpackArtifact("deps", scratch);
  const prefix = join(scratch, "prefix");
  const jobs = process.env.NUM_JOBS ? [`-j${process.env.NUM_JOBS}`] : [];
  run(
    compiler,
    [
      "build",
      ...jobs,
      "--prefix",
      prefix,
      // Forbids network access: every dependency comes from the verified archive.
      "--system",
      join(dependencies, `libghostty-vt-${pin.version}-deps`),
      "-Doptimize=ReleaseFast",
      "-Dtarget=x86_64-linux-gnu",
      "-Dcpu=baseline",
    ],
    {
      cwd: join(source, `libghostty-vt-${pin.version}`),
      // Zig 0.17 crashes on a global cache left over from another build.
      env: {
        ...process.env,
        ZIG_GLOBAL_CACHE_DIR: join(scratch, "zig-global-cache"),
        ZIG_LOCAL_CACHE_DIR: join(scratch, "zig-local-cache"),
      },
    },
  );
  cpSync(join(prefix, "include"), join(output, "include"), { recursive: true });
  mkdirSync(join(output, "lib"));
  copyFileSync(join(prefix, "lib", "libghostty-vt.a"), join(output, "lib", "libghostty-vt.a"));
}

function assertDeploymentTarget(library) {
  const required = [...capture("otool", ["-l", library]).matchAll(/^\s*minos (\S+)$/gm)];
  if (required.length === 0) throw new Error(`No macOS deployment target found in ${library}`);
  for (const [, version] of required) {
    const order = version.localeCompare(MACOS_DEPLOYMENT_TARGET, "en", { numeric: true });
    if (order > 0) {
      throw new Error(`${library} requires macOS ${version}, above ${MACOS_DEPLOYMENT_TARGET}`);
    }
  }
}

async function extractFromXcframework(arch, output, scratch) {
  const slice = join(
    await unpackArtifact("xcframework", scratch),
    "ghostty-vt.xcframework",
    "macos-arm64_x86_64",
  );
  cpSync(join(slice, "Headers"), join(output, "include"), { recursive: true });
  mkdirSync(join(output, "lib"));
  const library = join(output, "lib", "libghostty-vt.a");
  // rustc cannot read a universal archive, so keep only the target's slice.
  run("lipo", [join(slice, "libghostty-vt.a"), "-thin", arch, "-output", library]);
  assertDeploymentTarget(library);
}

function recipe() {
  const arch = MACOS_ARCHS[target];
  if (arch) {
    return {
      inputs: [],
      build: (output, scratch) => extractFromXcframework(arch, output, scratch),
    };
  }
  if (target === LINUX_TARGET) {
    const zig = findZig();
    return {
      inputs: [zig.version],
      build: (output, scratch) => buildFromSource(zig, output, scratch),
    };
  }
  throw new Error(`libghostty-vt is not supported for target ${target}`);
}

const { inputs, build } = recipe();
const script = readFileSync(fileURLToPath(import.meta.url));
const key = sha256(JSON.stringify([sha256(versionFile), sha256(script), target, ...inputs]));
const directory = join(cacheRoot, `${pin.version}-${target}-${key.slice(0, 16)}`);
process.stdout.write(await cachedDirectory(directory, build));
