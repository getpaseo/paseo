import React, { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import invariant from "tiny-invariant";
import { buildDiffDocumentModel, retainReusableModels, reviewGeometryKey } from "./model";
import type {
  BuildDiffDocumentModelInput,
  DiffDocumentModel,
  DiffPalette,
  DiffTypography,
  TextMeasurer,
} from "./types";

const MAX_MODEL_VARIANTS = 4;
const MAX_TYPOGRAPHY_RESOURCES = 4;

interface ModelVariant {
  measureText: TextMeasurer;
  layout: BuildDiffDocumentModelInput["layout"];
  wrapLines: boolean;
  viewportWidth: number;
  typographyKey: string;
  paletteKey: string;
  binaryLabel: string;
  tooLargeLabel: string;
  windowTop: number | undefined;
  windowHeight: number | undefined;
  anchorPath: string | undefined;
  anchorHunkIndex: number | undefined;
  anchorLineIndex: number | undefined;
  anchorSide: "old" | "new" | undefined;
  model: DiffDocumentModel;
  files: BuildDiffDocumentModelInput["files"];
  collapsedFilePaths: ReadonlySet<string>;
  models: DiffDocumentModel[];
}

interface TypographyResourceInput {
  typography: DiffTypography;
  load: () => Promise<void>;
  createMeasurer: () => TextMeasurer;
}

export interface DiffTypographyResource {
  typography: DiffTypography;
  measureText: TextMeasurer;
  isReady(): boolean;
  load(): Promise<DiffTypography>;
}

export interface DiffDocumentWorkspaceCache {
  buildModel(input: Omit<BuildDiffDocumentModelInput, "reuseFrom">): DiffDocumentModel;
  typography(input: TypographyResourceInput): DiffTypographyResource;
}

export function createDiffDocumentWorkspaceCache(): DiffDocumentWorkspaceCache {
  const variants: ModelVariant[] = [];
  const typographyResources = new Map<string, DiffTypographyResource>();

  return {
    buildModel(input) {
      const tKey = typographyKey(input.typography);
      const pKey = paletteKey(input.palette);
      const reviewGeometry = reviewGeometryKey(input.reviewActions);
      let variantIndex = -1;
      for (let i = 0; i < variants.length; i++) {
        if (matchesVariant(variants[i]!, input, tKey, pKey)) {
          variantIndex = i;
          break;
        }
      }
      const variant = variantIndex === -1 ? undefined : variants[variantIndex];
      if (
        variant &&
        variant.model.reviewGeometryKey === reviewGeometry &&
        (variant.model.rows.length === 0 || matchesMaterialization(variant, input)) &&
        samePaths(variant.collapsedFilePaths, input.collapsedFilePaths) &&
        sameFiles(variant.files, input.files)
      ) {
        variant.files = input.files;
        variant.collapsedFilePaths = input.collapsedFilePaths;
        if (variantIndex > 0) {
          variants.splice(variantIndex, 1);
          variants.unshift(variant);
        }
        return variant.model;
      }
      const model = buildDiffDocumentModel({ ...input, reuseFrom: variant?.models });
      const nextVariant = createModelVariant(input, tKey, pKey, model, variant?.models);
      if (variantIndex !== -1) variants.splice(variantIndex, 1);
      variants.unshift(nextVariant);
      if (variants.length > MAX_MODEL_VARIANTS) variants.length = MAX_MODEL_VARIANTS;
      return model;
    },
    typography(input) {
      const key = typographyKey(input.typography);
      const existing = typographyResources.get(key);
      if (existing) {
        typographyResources.delete(key);
        typographyResources.set(key, existing);
        return existing;
      }
      const resource = createTypographyResource(input);
      typographyResources.set(key, resource);
      while (typographyResources.size > MAX_TYPOGRAPHY_RESOURCES) {
        const oldestKey = typographyResources.keys().next().value;
        if (oldestKey === undefined) break;
        typographyResources.delete(oldestKey);
      }
      return resource;
    },
  };
}

function createTypographyResource(input: TypographyResourceInput): DiffTypographyResource {
  let ready = false;
  let pending: Promise<DiffTypography> | null = null;
  return {
    typography: input.typography,
    measureText: input.createMeasurer(),
    isReady: () => ready,
    load() {
      if (ready) return Promise.resolve(input.typography);
      pending ??= input.load().then(() => {
        ready = true;
        return input.typography;
      });
      return pending;
    },
  };
}

interface TypographyKeyCacheEntry {
  family: string;
  size: number;
  lineHeight: number;
  key: string;
}

const typographyKeyCache = new WeakMap<DiffTypography, TypographyKeyCacheEntry>();
const syntaxKeyCache = new WeakMap<Record<string, string>, string>();
const paletteKeyCache = new WeakMap<DiffPalette, { syntax: Record<string, string>; key: string }>();

function createModelVariant(
  input: Omit<BuildDiffDocumentModelInput, "reuseFrom">,
  tKey: string,
  pKey: string,
  model: DiffDocumentModel,
  previousModels: readonly DiffDocumentModel[] | undefined,
): ModelVariant {
  const anchor = input.materializationAnchor;
  const isTextAnchor = anchor?.kind === "text";
  return {
    measureText: input.measureText,
    layout: input.layout,
    wrapLines: input.wrapLines,
    viewportWidth: input.viewportWidth,
    typographyKey: tKey,
    paletteKey: pKey,
    binaryLabel: input.labels.binary,
    tooLargeLabel: input.labels.tooLarge,
    windowTop: input.materializationWindow?.top,
    windowHeight: input.materializationWindow?.height,
    anchorPath: isTextAnchor ? anchor.path : undefined,
    anchorHunkIndex: isTextAnchor ? anchor.sourceIdentity.hunkIndex : undefined,
    anchorLineIndex: isTextAnchor ? anchor.sourceIdentity.lineIndex : undefined,
    anchorSide: isTextAnchor ? anchor.sourceIdentity.side : undefined,
    model,
    files: input.files,
    collapsedFilePaths: input.collapsedFilePaths,
    models: retainReusableModels(previousModels, model),
  };
}

function matchesVariant(
  candidate: ModelVariant,
  input: Omit<BuildDiffDocumentModelInput, "reuseFrom">,
  tKey: string,
  pKey: string,
): boolean {
  return (
    candidate.measureText === input.measureText &&
    candidate.viewportWidth === input.viewportWidth &&
    candidate.layout === input.layout &&
    candidate.wrapLines === input.wrapLines &&
    candidate.typographyKey === tKey &&
    candidate.paletteKey === pKey &&
    candidate.binaryLabel === input.labels.binary &&
    candidate.tooLargeLabel === input.labels.tooLarge
  );
}

function matchesMaterialization(
  variant: ModelVariant,
  input: Omit<BuildDiffDocumentModelInput, "reuseFrom">,
): boolean {
  const materializationWindow = input.materializationWindow;
  if (
    variant.windowTop !== materializationWindow?.top ||
    variant.windowHeight !== materializationWindow?.height
  ) {
    return false;
  }
  const anchor = input.materializationAnchor;
  if (anchor?.kind !== "text") {
    return variant.anchorPath === undefined;
  }
  const id = anchor.sourceIdentity;
  return (
    variant.anchorPath === anchor.path &&
    variant.anchorHunkIndex === id.hunkIndex &&
    variant.anchorLineIndex === id.lineIndex &&
    variant.anchorSide === id.side
  );
}

function sameFiles(
  left: BuildDiffDocumentModelInput["files"],
  right: BuildDiffDocumentModelInput["files"],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function samePaths(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const path of left) {
    if (!right.has(path)) return false;
  }
  return true;
}

function typographyKey(typography: DiffTypography): string {
  const cached = typographyKeyCache.get(typography);
  if (
    cached &&
    cached.family === typography.family &&
    cached.size === typography.size &&
    cached.lineHeight === typography.lineHeight
  ) {
    return cached.key;
  }
  const key = `${typography.size}\0${typography.lineHeight}\0${typography.family}`;
  typographyKeyCache.set(typography, {
    family: typography.family,
    size: typography.size,
    lineHeight: typography.lineHeight,
    key,
  });
  return key;
}

function syntaxKey(syntax: Record<string, string>): string {
  const cached = syntaxKeyCache.get(syntax);
  if (cached !== undefined) return cached;
  const names = Object.keys(syntax);
  if (names.length > 1) names.sort();
  let result = "";
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    const value = syntax[name];
    result +=
      value === undefined
        ? `${name.length}:${name}=u;`
        : `${name.length}:${name}=s${value.length}:${value};`;
  }
  syntaxKeyCache.set(syntax, result);
  return result;
}

function encodeLengthPrefixed(value: string): string {
  return `${value.length}:${value}`;
}

function paletteKey(palette: DiffPalette): string {
  const cached = paletteKeyCache.get(palette);
  if (cached && cached.syntax === palette.syntax) {
    return cached.key;
  }
  const sKey = syntaxKey(palette.syntax);
  const key =
    `${encodeLengthPrefixed(palette.surface)}|` +
    `${encodeLengthPrefixed(palette.headerSurface)}|` +
    `${encodeLengthPrefixed(palette.border)}|` +
    `${encodeLengthPrefixed(palette.foreground)}|` +
    `${encodeLengthPrefixed(palette.foregroundMuted)}|` +
    `${encodeLengthPrefixed(palette.addition)}|` +
    `${encodeLengthPrefixed(palette.deletion)}|` +
    `${encodeLengthPrefixed(palette.additionBackground)}|` +
    `${encodeLengthPrefixed(palette.deletionBackground)}|` +
    `${encodeLengthPrefixed(palette.emptyBackground)}|` +
    `${encodeLengthPrefixed(palette.selection)}|` +
    `${encodeLengthPrefixed(palette.headerActiveSurface)}|` +
    `${encodeLengthPrefixed(palette.headerBorder)}|` +
    `${encodeLengthPrefixed(palette.statusSuccess)}|` +
    `${encodeLengthPrefixed(palette.statusDanger)}|` +
    `${encodeLengthPrefixed(palette.statusWarning)}|` +
    `${sKey.length}:${sKey}`;
  paletteKeyCache.set(palette, { syntax: palette.syntax, key });
  return key;
}

const WorkspaceCacheContext = createContext<DiffDocumentWorkspaceCache | null>(null);

export function useDiffDocumentWorkspaceCacheBridge() {
  const cache = useDiffDocumentWorkspaceCache();
  return useCallback(
    (children: ReactNode) => (
      <WorkspaceCacheContext.Provider value={cache}>{children}</WorkspaceCacheContext.Provider>
    ),
    [cache],
  );
}

export function DiffDocumentWorkspaceCacheProvider({ children }: { children: ReactNode }) {
  const [cache] = useState(createDiffDocumentWorkspaceCache);
  return <WorkspaceCacheContext.Provider value={cache}>{children}</WorkspaceCacheContext.Provider>;
}

export function useDiffDocumentWorkspaceCache(): DiffDocumentWorkspaceCache {
  const cache = useContext(WorkspaceCacheContext);
  invariant(cache, "DiffDocumentWorkspaceCacheProvider is required");
  return cache;
}
