import { open } from "node:fs/promises";
import { fetchReleaseField, type LatestReleaseLookup } from "../release-check.js";

export const PI_RUST_INSTALL_URL = "https://pi-rust.com/install/";

/**
 * pi-rust is a single native executable (Mach-O, ELF or PE). Upstream pi is an npm-installed
 * Node script with a `#!/usr/bin/env node` shebang, so the executable's own format identifies
 * which harness it is: a native binary is pi-rust, anything else is the TypeScript harness.
 * This reads the file's first bytes rather than asking the CLI anything, so it does not depend
 * on any subcommand — it stays correct if a future upstream pi gains one.
 */
const MACHO_MAGICS = [
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64-bit
  [0xce, 0xfa, 0xed, 0xfe], // Mach-O 32-bit
  [0xfe, 0xed, 0xfa, 0xcf], // Mach-O 64-bit (swapped)
  [0xfe, 0xed, 0xfa, 0xce], // Mach-O 32-bit (swapped)
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O fat binary
  [0xca, 0xfe, 0xba, 0xbf], // Mach-O fat binary (64-bit)
];

export function isNativeExecutable(bytes: Uint8Array): boolean {
  if (bytes.length >= 4) {
    if (MACHO_MAGICS.some((magic) => magic.every((byte, index) => bytes[index] === byte)))
      return true;
    // ELF
    if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46)
      return true;
  }
  // PE/COFF (MZ) header — two bytes, so it may appear even if fewer than four were read.
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) return true;
  return false;
}

/** Whether the executable at `command` is a native binary (pi-rust) rather than a script. */
export async function isPiRustExecutable(command: string): Promise<boolean> {
  try {
    const handle = await open(command, "r");
    try {
      const buffer = Buffer.alloc(4);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return isNativeExecutable(buffer.subarray(0, bytesRead));
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/** The release pi-rust's own installer installs, from the GitHub releases page. */
export const lookupLatestPiRustRelease: LatestReleaseLookup = async ({ signal }) => {
  const tag = await fetchReleaseField({
    url: "https://api.github.com/repos/yannelli/pi-rust/releases/latest",
    field: "tag_name",
    signal,
  });
  return tag.replace(/^v/i, "");
};
