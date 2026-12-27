import { getFileNameFromPath } from "./utils";

interface PhotoFormat {
  extension: string;
  uti: string;
}

/** Cached images can have no extension. Use the bytes to name the copy handed to iOS. */
export function photoFormat(header: Uint8Array): PhotoFormat | null {
  if (header.length < 12) return null;
  const signature = String.fromCharCode(...header.subarray(0, 12));
  if (signature.startsWith("\x89PNG\r\n\x1a\n")) return { extension: "png", uti: "public.png" };
  if (signature.startsWith("\xff\xd8\xff")) return { extension: "jpg", uti: "public.jpeg" };
  if (/^GIF8[79]a/.test(signature)) return { extension: "gif", uti: "com.compuserve.gif" };
  if (signature.startsWith("RIFF") && signature.endsWith("WEBP")) {
    return { extension: "webp", uti: "org.webmproject.webp" };
  }
  if (signature.startsWith("BM")) return { extension: "bmp", uti: "com.microsoft.bmp" };
  if (signature.startsWith("II*\0") || signature.startsWith("MM\0*")) {
    return { extension: "tiff", uti: "public.tiff" };
  }
  if (signature.slice(4, 8) === "ftyp") {
    const brand = signature.slice(8);
    if (["heic", "heix", "hevc", "hevx"].includes(brand))
      return { extension: "heic", uti: "public.heic" };
    if (["mif1", "msf1"].includes(brand)) return { extension: "heif", uti: "public.heif" };
    if (["avif", "avis"].includes(brand)) return { extension: "avif", uti: "public.avif" };
  }
  return null;
}

/** A Markdown label can include paths, URL parameters or text that looks like an extension. */
export function photoName(fileName: string | null | undefined, format: PhotoFormat): string {
  const name = getFileNameFromPath(fileName?.split(/[?#]/, 1)[0]) ?? "";
  const stem = name
    .replace(/\.[^.]*$/, "")
    .replace(/[^\p{L}\p{M}\p{N} _-]/gu, "_")
    .trim();
  return `${stem.slice(0, 60) || "Paseo"}.${format.extension}`;
}
