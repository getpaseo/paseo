import { access, readFile, realpath, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { type DefaultTreeAdapterMap, parse } from "parse5";
import type { VideoStaticCheckResult, VideoStaticIssue } from "./types.js";

export interface StaticCheckOptions {
  htmlPath: string;
  /** The caller's workspace root. Local assets and duration hints must stay inside it. */
  callerCwd?: string;
  expectedDurationMs?: number;
}

export const PASEO_DURATION_META = "paseo-video-duration";
const DURATION_PATTERN = /^\d+(?:\.\d+)?$/;
const PREFERS_COLOR_SCHEME_PATTERN = /prefers-color-scheme/;
const LOCAL_SCHEME_PATTERN = /^(?:file|data|blob|about):/i;
const EXTERNAL_SCHEME_PATTERN = /^(?:https?|\/\/)/i;
const CSS_COMMENT_PATTERN = /\/\*[\s\S]*?\*\//g;
const CSS_URL_PATTERN = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;
const CSS_IMPORT_PATTERN = /@import\s+(?:url\(\s*)?(['"])([^'"]+)\1/g;
const HTML_URL_ATTRIBUTES = new Set(["href", "src", "poster", "srcset"]);
const LAZY_DECODING_TAGS = new Set(["img", "video", "audio", "source"]);
const STATIC_DURATION_PATTERN =
  /(?:setDuration\s*\(\s*(\d+(?:\.\d+)?)\s*\)|durationMs\s*[:=]\s*(\d+(?:\.\d+)?))/;

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
type TextNode = DefaultTreeAdapterMap["textNode"];

interface Attribute {
  name: string;
  value: string;
}

interface Stylesheet {
  path: string;
  content: string;
}

interface StylesheetReference {
  basePath: string;
  reference: string;
}

interface HtmlScan {
  durationMs: number | null;
  referencedAssets: string[];
  inlineStyles: string;
  scripts: Array<{ src: string | null; text: string }>;
  linkedStylesheets: string[];
}

class StaticCheckAccumulator {
  readonly errors: VideoStaticIssue[] = [];
  readonly warnings: VideoStaticIssue[] = [];
  readonly assets = new Set<string>();

  error(code: string, message: string, path?: string): void {
    this.errors.push(path ? { code, message, path } : { code, message });
  }

  warning(code: string, message: string, path?: string): void {
    this.warnings.push(path ? { code, message, path } : { code, message });
  }
}

async function isExistingFile(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isFile();
  } catch {
    return false;
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function checkVideoSceneStatic(
  options: StaticCheckOptions,
): Promise<VideoStaticCheckResult> {
  const report = new StaticCheckAccumulator();
  const htmlPath = resolve(options.htmlPath);

  if (!(await isExistingFile(htmlPath))) {
    report.error("html_missing", `Scene HTML file not found: ${htmlPath}`, htmlPath);
    return finishCheck(htmlPath, null, report);
  }
  if (extname(htmlPath).toLowerCase() !== ".html") {
    report.error("html_extension", `Scene entry must be an .html file, got ${htmlPath}`, htmlPath);
  }
  if (options.callerCwd) {
    await reportAssetsOutsideWorkspace(report, options.callerCwd, [htmlPath]);
  }

  const html = await readFile(htmlPath, "utf8");
  const scan = scanHtml(html, htmlPath, report);
  const stylesheets: Stylesheet[] = [];
  for (const href of scan.linkedStylesheets) {
    const cssPath = await resolveReference(report, htmlPath, href, "stylesheet");
    if (!cssPath) {
      continue;
    }
    report.assets.add(cssPath);
    stylesheets.push({ path: cssPath, content: await readFile(cssPath, "utf8") });
  }

  const localReferences: StylesheetReference[] = scan.referencedAssets.map((reference) => ({
    basePath: htmlPath,
    reference,
  }));
  for (const stylesheet of stylesheets) {
    const references = [
      ...collectStylesheetReferences(stylesheet.content),
      ...collectCssImportReferences(stylesheet.content),
    ];
    localReferences.push(
      ...references.map((reference) => ({ basePath: stylesheet.path, reference })),
    );
  }
  const inlineStyleReferences = scan.inlineStyles.trim()
    ? collectStylesheetReferences(scan.inlineStyles)
    : [];
  if (inlineStyleReferences.length > 0) {
    report.warning(
      "inline_style_reference",
      `Inline <style> references ${inlineStyleReferences.length} url(...) asset(s) that are not checked; move them into a linked stylesheet.`,
      htmlPath,
    );
  }

  for (const { basePath, reference } of localReferences) {
    const assetPath = await resolveReference(report, basePath, reference, "asset");
    if (assetPath) {
      report.assets.add(assetPath);
    }
  }
  if (options.callerCwd) {
    await reportAssetsOutsideWorkspace(report, options.callerCwd, Array.from(report.assets));
  }

  const scriptText = [
    html,
    ...scan.scripts.map((script) => script.text),
    ...stylesheets.map((stylesheet) => stylesheet.content),
  ].join("\n");
  reportNondeterminismWarnings(report, scriptText, stylesheets);

  checkExpectedDuration(report, scan.durationMs, options.expectedDurationMs);
  return finishCheck(htmlPath, scan.durationMs, report);
}

/** True when `target` is `root` or sits below it, after resolving symlinks on the existing prefix. */
export async function isPathInside(root: string, target: string): Promise<boolean> {
  const realRoot = await realpathOrResolve(root);
  const realTarget = await realpathOrResolve(target);
  if (realTarget === realRoot) {
    return true;
  }
  const relativePath = relative(realRoot, realTarget);
  return relativePath.length > 0 && !relativePath.startsWith("..") && !isAbsolute(relativePath);
}

async function realpathOrResolve(path: string): Promise<string> {
  let existing = resolve(path);
  const missingSegments: string[] = [];
  while (!(await pathExists(existing))) {
    const parent = dirname(existing);
    if (parent === existing) {
      return resolve(path);
    }
    missingSegments.unshift(existing.slice(parent.length).replace(/^[\\/]/, ""));
    existing = parent;
  }
  return resolve(await realpath(existing), ...missingSegments);
}

async function reportAssetsOutsideWorkspace(
  report: StaticCheckAccumulator,
  callerCwd: string,
  assets: string[],
): Promise<void> {
  for (const asset of assets) {
    if (!(await isPathInside(callerCwd, asset))) {
      report.error(
        "path_outside_workspace",
        `Scene references ${asset}, which is outside the caller workspace ${resolve(callerCwd)}.`,
        asset,
      );
    }
  }
}

function scanHtml(html: string, htmlPath: string, report: StaticCheckAccumulator): HtmlScan {
  const document = parse(html, { sourceCodeLocationInfo: true });
  const scan: HtmlScan = {
    durationMs: null,
    referencedAssets: [],
    inlineStyles: "",
    scripts: [],
    linkedStylesheets: [],
  };
  const duringScan = { scan, report, htmlPath };
  walk(document, (node) => {
    if (isElement(node)) {
      visitSceneElement(duringScan, node);
    }
  });
  scan.durationMs ??= inferStaticDuration(scan.scripts.map((script) => script.text).join("\n"));
  return scan;
}

interface ScanContext {
  scan: HtmlScan;
  report: StaticCheckAccumulator;
  htmlPath: string;
}

function visitSceneElement({ scan, report, htmlPath }: ScanContext, node: Element): void {
  const attributes = attributeMap(node.attrs);
  if (visitHeadElement({ scan, report, htmlPath, node, attributes })) {
    return;
  }
  for (const attribute of node.attrs) {
    const isReferencedUrl = HTML_URL_ATTRIBUTES.has(attribute.name);
    if (isReferencedUrl && attribute.value.trim().length > 0) {
      scan.referencedAssets.push(...splitSrcset(attribute.value));
    }
  }
  if (LAZY_DECODING_TAGS.has(node.tagName) && attributes.get("loading") === "lazy") {
    report.warning(
      "lazy_loading",
      `<${node.tagName} loading="lazy"> may defer decoding past the capture; remove it for deterministic frames.`,
      htmlPath,
    );
  }
}

/** Handles the elements whose meaning is not just their url attributes. True when consumed. */
function visitHeadElement(
  context: ScanContext & { node: Element; attributes: Map<string, string> },
): boolean {
  const { scan, report, htmlPath, node, attributes } = context;
  const tag = node.tagName;
  if (tag === "meta" && attributes.get("name")?.toLowerCase() === PASEO_DURATION_META) {
    scan.durationMs = parseDurationHint(attributes.get("content") ?? "", htmlPath, report);
    return true;
  }
  if (tag === "style") {
    scan.inlineStyles += `${textContent(node)}\n`;
    return true;
  }
  if (tag === "script") {
    scan.scripts.push({ src: attributes.get("src") ?? null, text: textContent(node) });
    const src = attributes.get("src");
    if (attributes.get("type") === "module" && src?.trim()) {
      report.error(
        "module_script_path",
        `Module scripts are not supported in scene HTML; inline the code instead of loading ${src}.`,
        htmlPath,
      );
    }
    if (src) {
      scan.referencedAssets.push(src);
    }
    return true;
  }
  if (tag === "link") {
    return visitLinkElement({ scan, report, htmlPath, attributes });
  }
  return false;
}

function visitLinkElement(context: ScanContext & { attributes: Map<string, string> }): boolean {
  const { scan, report, htmlPath, attributes } = context;
  const href = attributes.get("href");
  const rel = (attributes.get("rel") ?? "").toLowerCase().split(/\s+/);
  if (href && rel.includes("stylesheet")) {
    scan.linkedStylesheets.push(href);
    return true;
  }
  if (rel.includes("modulepreload")) {
    report.error(
      "module_script_path",
      `Module scripts are not supported in scene HTML; inline the code instead of loading ${href ?? "a module"}.`,
      htmlPath,
    );
    return true;
  }
  return false;
}

function inferStaticDuration(scriptText: string): number | null {
  const match = STATIC_DURATION_PATTERN.exec(scriptText);
  if (!match) {
    return null;
  }
  return Number(match[1] ?? match[2]);
}

function parseDurationHint(
  content: string,
  htmlPath: string,
  report: StaticCheckAccumulator,
): number | null {
  const trimmed = content.trim();
  if (!DURATION_PATTERN.test(trimmed)) {
    report.error(
      "duration_invalid",
      `<meta name="${PASEO_DURATION_META}"> must be a non-negative number of milliseconds, got "${content}".`,
      htmlPath,
    );
    return null;
  }
  return Number(trimmed);
}

async function resolveReference(
  report: StaticCheckAccumulator,
  basePath: string,
  rawReference: string,
  kind: string,
): Promise<string | null> {
  const reference = rawReference.trim();
  if (reference.length === 0 || reference.startsWith("#") || LOCAL_SCHEME_PATTERN.test(reference)) {
    return null;
  }
  if (EXTERNAL_SCHEME_PATTERN.test(reference)) {
    report.warning(
      "external_reference",
      `${kind} loads ${reference} from the network; downloaded resources make frames non-deterministic and may fail offline.`,
      basePath,
    );
    return null;
  }
  const withoutQuery = reference.split(/[?#]/)[0];
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    report.warning(
      "malformed_url",
      `${kind} reference ${reference} has invalid percent-encoding; using it verbatim.`,
      basePath,
    );
  }
  if (decoded.startsWith("/")) {
    report.error(
      "absolute_reference",
      `${kind} reference ${reference} is absolute and is not checked; use a path relative to the scene HTML.`,
      basePath,
    );
    return null;
  }
  const assetPath = resolve(dirname(basePath), decoded);
  if (!(await isExistingFile(assetPath))) {
    report.error(
      "missing_local_asset",
      `${kind} ${reference} does not exist at ${assetPath}.`,
      assetPath,
    );
    return null;
  }
  return assetPath;
}

function collectCssImportReferences(css: string): string[] {
  const stripped = css.replace(CSS_COMMENT_PATTERN, "");
  return Array.from(stripped.matchAll(CSS_IMPORT_PATTERN), (match) => match[2]);
}

function collectStylesheetReferences(css: string): string[] {
  const stripped = css.replace(CSS_COMMENT_PATTERN, "").replace(CSS_IMPORT_PATTERN, "");
  return Array.from(stripped.matchAll(CSS_URL_PATTERN), (match) => match[2]);
}

function reportNondeterminismWarnings(
  report: StaticCheckAccumulator,
  scriptText: string,
  stylesheets: Stylesheet[],
): void {
  if (/\bMath\.random\s*\(/.test(scriptText)) {
    report.warning(
      "math_random",
      "Scene calls Math.random(); the renderer pins it to 0.5 so frames are reproducible.",
    );
  }
  if (/(?:^|[^.\w])crypto\.getRandomValues\s*\(/.test(scriptText)) {
    report.warning(
      "crypto_random",
      "Scene calls crypto.getRandomValues(); random values differ between renders.",
    );
  }
  if (/Date\.now\s*\(\s*\)|new Date\s*\(\s*\)/.test(scriptText)) {
    report.warning(
      "wall_clock",
      "Scene reads the wall clock; the renderer fixes it to 2024-01-01T00:00:00Z at scene time 0.",
    );
  }
  for (const stylesheet of stylesheets) {
    if (PREFERS_COLOR_SCHEME_PATTERN.test(stylesheet.content)) {
      report.warning(
        "prefers_color_scheme",
        `${stylesheet.path} branches on prefers-color-scheme; the renderer always uses light.`,
        stylesheet.path,
      );
    }
  }
}

function checkExpectedDuration(
  report: StaticCheckAccumulator,
  metaDurationMs: number | null,
  expectedDurationMs: number | undefined,
): void {
  if (expectedDurationMs === undefined) {
    return;
  }
  if (metaDurationMs === null) {
    report.warning(
      "duration_hint_missing",
      `Scene does not declare <meta name="${PASEO_DURATION_META}">; duration could not be verified.`,
    );
    return;
  }
  if (Number.isNaN(metaDurationMs)) {
    return;
  }
  if (metaDurationMs !== expectedDurationMs) {
    report.error(
      "duration_mismatch",
      `Scene declares ${metaDurationMs}ms but the caller expected ${expectedDurationMs}ms.`,
    );
  }
}

function finishCheck(
  htmlPath: string,
  durationMs: number | null,
  report: StaticCheckAccumulator,
): VideoStaticCheckResult {
  const resolvedDuration = durationMs !== null && Number.isFinite(durationMs) ? durationMs : null;
  return {
    ok: report.errors.length === 0,
    htmlPath,
    durationMs: resolvedDuration,
    errors: report.errors,
    warnings: report.warnings,
    assets: Array.from(report.assets).sort(),
  };
}

function splitSrcset(value: string): string[] {
  return value
    .split(",")
    .map((candidate) => candidate.trim().split(/\s+/)[0])
    .filter((candidate) => candidate.length > 0);
}

function attributeMap(attributes: Attribute[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const attribute of attributes) {
    map.set(attribute.name.toLowerCase(), attribute.value);
  }
  return map;
}

function walk(node: Node, visit: (node: Node) => void): void {
  visit(node);
  if (!isElement(node) && node.nodeName !== "#document" && node.nodeName !== "#document-fragment") {
    return;
  }
  for (const child of node.childNodes) {
    walk(child, visit);
  }
}

function isElement(node: Node): node is Element {
  return "tagName" in node;
}

function textContent(node: Node): string {
  const texts: string[] = [];
  const collect = (current: Node) => {
    if (current.nodeName === "#text") {
      texts.push((current as TextNode).value);
      return;
    }
    if ("childNodes" in current) {
      for (const child of current.childNodes) {
        collect(child);
      }
    }
  };
  collect(node);
  return texts.join("");
}
