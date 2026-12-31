import React, { forwardRef, type ComponentType } from "react";
import type { ColorValue, StyleProp, ViewProps, ViewStyle } from "react-native";
import type { LucideIcon, LucideProps } from "lucide-react-native";
import type { NativeProps } from "./PaseoLucideIconViewNativeComponent";

export interface LucideContextValue {
  size?: number | string;
  color?: ColorValue;
  strokeWidth?: number | string;
  absoluteStrokeWidth?: boolean;
  nonScalingStroke?: boolean;
  className?: string;
}

export interface LucideIconFactoryDeps {
  NativeIconView: ComponentType<NativeProps>;
  useLucideContext: () => LucideContextValue | undefined;
  flattenStyle: (style: StyleProp<ViewStyle>) => Record<string, unknown> | undefined;
}

type IconInput = string | { name?: string };

const DEFAULT_SIZE = 24;
const DEFAULT_STROKE_WIDTH = 2;
const DEFAULT_COLOR = "#000000";
const CANONICAL_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function toKebabCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1-$2")
    .replace(/([a-zA-Z])([0-9])/g, "$1-$2")
    .toLowerCase();
}

function toPascalCase(value: string): string {
  return value
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

function toPositiveNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function isNoneOrTransparent(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "" || normalized === "none" || normalized === "transparent";
}

function isCurrentColor(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "currentcolor";
}

function resolveColorValue(
  raw: unknown,
  styleColor: ColorValue | undefined,
  fallback: ColorValue | undefined,
): ColorValue | undefined {
  if (raw === undefined || raw === null) return fallback;
  if (isNoneOrTransparent(raw)) return undefined;
  if (isCurrentColor(raw)) {
    if (
      styleColor !== undefined &&
      styleColor !== null &&
      !isNoneOrTransparent(styleColor) &&
      !isCurrentColor(styleColor)
    ) {
      return styleColor;
    }
    return fallback;
  }
  return raw as ColorValue;
}

function resolveIconSlug(iconDataOrName: IconInput): string {
  if (typeof iconDataOrName === "string") {
    return CANONICAL_SLUG.test(iconDataOrName) ? iconDataOrName : toKebabCase(iconDataOrName);
  }
  if (iconDataOrName && typeof iconDataOrName.name === "string") {
    return iconDataOrName.name;
  }
  return "";
}

export function createLucideIconFactory({
  NativeIconView,
  useLucideContext,
  flattenStyle,
}: LucideIconFactoryDeps) {
  return function createGpuiLucideIcon(
    iconDataOrName: IconInput,
    _iconNode?: unknown,
    _aliases?: unknown,
  ): LucideIcon {
    const iconName = resolveIconSlug(iconDataOrName);

    const IconComponent = forwardRef<unknown, LucideProps & Record<string, unknown>>(
      function GpuiLucideIcon(props, ref) {
        const {
          color,
          stroke,
          fill,
          size,
          width,
          height,
          strokeWidth,
          absoluteStrokeWidth,
          nonScalingStroke: _nonScalingStroke,
          strokeLinecap: _strokeLinecap,
          strokeLinejoin: _strokeLinejoin,
          strokeOpacity: _strokeOpacity,
          fillOpacity: _fillOpacity,
          viewBox: _viewBox,
          children: _children,
          className: _className,
          opacity,
          style,
          testID,
          accessibilityLabel,
          ...rest
        } = props;

        const ctx = useLucideContext() ?? {};
        const contextSize = toPositiveNumber(ctx.size, DEFAULT_SIZE);
        const contextStrokeWidth = toPositiveNumber(ctx.strokeWidth, DEFAULT_STROKE_WIDTH);
        const contextAbsoluteStrokeWidth = ctx.absoluteStrokeWidth ?? false;
        const contextColor = ctx.color ?? "currentColor";

        const resolvedSize = toPositiveNumber(size, contextSize);
        const resolvedWidth = toPositiveNumber(width, resolvedSize);
        const resolvedHeight = toPositiveNumber(height, resolvedSize);
        const effectiveSize = Math.max(resolvedWidth, resolvedHeight);

        const rawStrokeWidth = toPositiveNumber(strokeWidth, contextStrokeWidth);
        const useAbsoluteStrokeWidth = absoluteStrokeWidth ?? contextAbsoluteStrokeWidth;
        const effectiveStrokeWidth =
          useAbsoluteStrokeWidth && resolvedWidth > 0
            ? (rawStrokeWidth * DEFAULT_SIZE) / resolvedWidth
            : rawStrokeWidth;

        let styleColor: ColorValue | undefined;
        let forwardedStyle: StyleProp<ViewStyle>;
        const resolvedOpacity = opacity !== undefined ? toPositiveNumber(opacity, 1) : undefined;
        const baseStyle: ViewStyle =
          resolvedOpacity !== undefined
            ? { width: resolvedWidth, height: resolvedHeight, opacity: resolvedOpacity }
            : { width: resolvedWidth, height: resolvedHeight };

        if (style != null) {
          const flat = flattenStyle(style as StyleProp<ViewStyle>);
          if (flat && "color" in flat && flat.color !== undefined) {
            styleColor = flat.color as ColorValue;
            const { color: _strippedColor, ...cleanStyle } = flat;
            forwardedStyle = [baseStyle, cleanStyle as ViewStyle];
          } else {
            forwardedStyle = [baseStyle, style as StyleProp<ViewStyle>];
          }
        } else {
          forwardedStyle = baseStyle;
        }

        const rawStroke = stroke !== undefined ? stroke : (color ?? contextColor);
        const strokeColor = resolveColorValue(rawStroke, styleColor, DEFAULT_COLOR);
        const fillColor =
          fill === undefined || fill === null
            ? undefined
            : resolveColorValue(fill, strokeColor, DEFAULT_COLOR);

        const nativeProps: NativeProps & { ref?: React.Ref<unknown> } = {
          ...(rest as ViewProps),
          ref,
          iconName,
          size: effectiveSize,
          strokeColor,
          fillColor,
          strokeWidth: effectiveStrokeWidth,
          style: forwardedStyle,
          testID: typeof testID === "string" ? testID : undefined,
          accessibilityLabel:
            typeof accessibilityLabel === "string" ? accessibilityLabel : undefined,
        };

        return React.createElement(
          NativeIconView as ComponentType<typeof nativeProps>,
          nativeProps,
        );
      },
    );

    if (iconName) {
      IconComponent.displayName = toPascalCase(iconName);
    }

    return IconComponent as unknown as LucideIcon;
  };
}
