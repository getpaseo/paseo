// Generates (or verifies with `--check`) packages/paseo-rich-prompt/desktop/src/file_icons.rs
// from packages/app/src/components/material-file-icons.ts and file-icon-svg.ts (OKLab chroma 0.65).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(pkgRoot, "../..");
const sourcePath = path.join(repoRoot, "packages/app/src/components/material-file-icons.ts");
const outputPath = path.join(pkgRoot, "desktop/src/file_icons.rs");
const ICON_CHROMA = 0.65;

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(c) {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
}

function linearRgbToOklab(r, g, b) {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

function oklabToLinearRgb({ L, a, b }) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

function toHexChannel(channel) {
  return Math.min(255, Math.max(0, Math.round(channel * 255)))
    .toString(16)
    .padStart(2, "0");
}

function desaturateHexColor(hex, amount) {
  const body = hex.startsWith("#") ? hex.slice(1) : hex;
  if (!/^[0-9a-fA-F]+$/.test(body)) return hex;
  let expanded;
  if (body.length === 3) {
    expanded = `${body[0]}${body[0]}${body[1]}${body[1]}${body[2]}${body[2]}`;
  } else if (body.length === 6) {
    expanded = body;
  } else {
    return hex;
  }
  const r = Number.parseInt(expanded.slice(0, 2), 16) / 255;
  const g = Number.parseInt(expanded.slice(2, 4), 16) / 255;
  const b = Number.parseInt(expanded.slice(4, 6), 16) / 255;
  const lab = linearRgbToOklab(srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
  const [lr, lg, lb] = oklabToLinearRgb({ L: lab.L, a: lab.a * amount, b: lab.b * amount });
  return `#${toHexChannel(linearToSrgb(lr))}${toHexChannel(linearToSrgb(lg))}${toHexChannel(linearToSrgb(lb))}`;
}

const src = readFileSync(sourcePath, "utf8");
const iconsBlock = src.match(/const SVG_ICONS: Record<string, string> = \{([\s\S]*?)\};/)?.[1];
const extBlock = src.match(
  /const EXTENSION_TO_ICON: Record<string, string> = \{([\s\S]*?)\};/,
)?.[1];
if (!iconsBlock || !extBlock) {
  throw new Error(`Failed to parse icon tables from ${sourcePath}`);
}
const icons = [...iconsBlock.matchAll(/^\s*([a-zA-Z0-9_]+):\s*`([^`]*)`,?$/gm)].map((m) => [
  m[1],
  m[2],
]);
const exts = [...extBlock.matchAll(/^\s*([a-zA-Z0-9_]+):\s*"([^"]+)",?$/gm)].map((m) => [
  m[1],
  m[2],
]);
const defaultSvg = icons.find(([name]) => name === "_default")?.[1];
if (!defaultSvg) {
  throw new Error(`Missing _default icon in ${sourcePath}`);
}
const tone = (svg) => svg.replace(/#[0-9a-fA-F]+/g, (hex) => desaturateHexColor(hex, ICON_CHROMA));

const generated = [
  "// Generated from packages/app/src/components/material-file-icons.ts with OKLab chroma 0.65",
  "// matching packages/app/src/components/file-icon-svg.ts. Pure Rust with zero GPUI deps.",
  "",
  "/// Returns the toned Material file icon SVG XML for `file_name`.",
  "pub fn file_icon_svg(file_name: &str) -> (&'static str, &'static str) {",
  "    let key = file_extension(file_name)",
  "        .and_then(icon_key_for_extension)",
  '        .unwrap_or("_default");',
  "    (key, svg_for_key(key))",
  "}",
  "",
  "/// Returns the lowercase extension after the last dot, matching `material-file-icons.ts`.",
  "pub fn file_extension(file_name: &str) -> Option<String> {",
  "    let idx = file_name.rfind('.')?;",
  "    if idx + 1 >= file_name.len() {",
  "        return None;",
  "    }",
  "    Some(file_name[idx + 1..].to_lowercase())",
  "}",
  "",
  "fn icon_key_for_extension(ext: String) -> Option<&'static str> {",
  "    match ext.as_str() {",
  ...exts.map(([ext, icon]) => `        "${ext}" => Some("${icon}"),`),
  "        _ => None,",
  "    }",
  "}",
  "",
  "fn svg_for_key(key: &str) -> &'static str {",
  "    match key {",
  ...icons.map(([name, svg]) => `        "${name}" => r##"${tone(svg)}"##,`),
  `        _ => r##"${tone(defaultSvg)}"##,`,
  "    }",
  "}",
  "",
].join("\n");

if (process.argv.includes("--check")) {
  const current = readFileSync(outputPath, "utf8");
  if (current !== generated) {
    console.error(
      `${outputPath} is out of date with ${sourcePath}; run node packages/paseo-rich-prompt/scripts/generate-file-icons.mjs`,
    );
    process.exit(1);
  }
  console.log(`file_icons.rs matches ${icons.length} icons / ${exts.length} extensions`);
} else {
  writeFileSync(outputPath, generated);
  console.log(`Wrote ${outputPath} (${icons.length} icons / ${exts.length} extensions)`);
}
