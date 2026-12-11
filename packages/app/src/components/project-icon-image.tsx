import { Buffer } from "buffer";
import { type ReactElement, useMemo } from "react";
import { Image, type ImageStyle, type StyleProp, View } from "react-native";
import { parse, SvgAst, type JsxAST } from "react-native-svg";
import { inlineStyles } from "react-native-svg/css";

const SVG_MIME_TYPE = "image/svg+xml";
const ICO_MIME_TYPES = new Set(["image/x-icon", "image/vnd.microsoft.icon"]);
const SVG_CONTAINER = { overflow: "hidden" } as const;
const SVG_SIZE = { width: "100%", height: "100%" } as const;

export interface ProjectIconImageProps {
  dataUri: string;
  fallback: ReactElement;
  style: StyleProp<ImageStyle>;
  testID?: string;
}

/** How an icon draws: a parsed SVG, an image the platform decodes, or the fallback. */
type ProjectIcon = { kind: "svg"; ast: JsxAST } | { kind: "image" } | { kind: "fallback" };

/**
 * Icons by data URI. An SVG icon parses its XML and CSS in JavaScript, which costs more than the
 * rest of a list row together. Lists draw the same few project icons on many rows, and mount them
 * again as rows scroll in, so each icon parses once. The bound only caps memory: a host has far
 * fewer projects.
 */
const icons = new Map<string, ProjectIcon>();
const MAX_ICONS = 64;

function readIcon(dataUri: string): ProjectIcon {
  const known = icons.get(dataUri);
  if (known) return known;
  const icon = parseIcon(dataUri);
  if (icons.size >= MAX_ICONS) {
    const oldest = icons.keys().next().value;
    if (oldest !== undefined) icons.delete(oldest);
  }
  icons.set(dataUri, icon);
  return icon;
}

function parseIcon(dataUri: string): ProjectIcon {
  const parts = parseDataUri(dataUri);
  if (parts?.mimeType === SVG_MIME_TYPE) {
    try {
      const ast = parse(Buffer.from(parts.payload, "base64").toString("utf8"), inlineStyles);
      // Invalid repository SVGs use the same fallback as unsupported icon formats.
      return ast ? { kind: "svg", ast } : { kind: "fallback" };
    } catch {
      return { kind: "fallback" };
    }
  }
  if (parts && ICO_MIME_TYPES.has(parts.mimeType)) return { kind: "fallback" };
  return { kind: "image" };
}

function parseDataUri(dataUri: string): { mimeType: string; payload: string } | null {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUri);
  if (!match) return null;

  const [, mimeType, payload] = match;
  return mimeType && payload ? { mimeType: mimeType.toLowerCase(), payload } : null;
}

export function ProjectIconImage({ dataUri, fallback, style, testID }: ProjectIconImageProps) {
  const icon = readIcon(dataUri);
  const source = useMemo(() => ({ uri: dataUri }), [dataUri]);
  const svgContainerStyle = useMemo(() => [style, SVG_CONTAINER], [style]);

  if (icon.kind === "svg") {
    return (
      <View style={svgContainerStyle} testID={testID}>
        <SvgAst ast={icon.ast} override={SVG_SIZE} />
      </View>
    );
  }
  if (icon.kind === "fallback") return fallback;
  return <Image source={source} style={style} testID={testID} />;
}
