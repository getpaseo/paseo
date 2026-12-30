import { createElement, type ReactNode } from "react";

const Stub = () => null;

interface SvgPresentationProps {
  fill?: string;
  stroke?: string;
  strokeWidth?: number | string;
  strokeLinecap?: "butt" | "round" | "square" | "inherit";
  strokeLinejoin?: "miter" | "round" | "bevel" | "inherit";
}

function Svg({
  width,
  height,
  viewBox,
  fill,
  stroke,
  strokeWidth,
  strokeLinecap,
  strokeLinejoin,
  children,
}: SvgPresentationProps & {
  width?: number | string;
  height?: number | string;
  viewBox?: string;
  children?: ReactNode;
}) {
  return createElement(
    "svg",
    { width, height, viewBox, fill, stroke, strokeWidth, strokeLinecap, strokeLinejoin },
    children,
  );
}

export default Svg;
export const Circle = Stub;
export const Defs = Stub;
export const G = Stub;
export const Line = ({
  x1,
  y1,
  x2,
  y2,
  fill,
  stroke,
  strokeWidth,
  strokeLinecap,
  strokeLinejoin,
}: SvgPresentationProps & {
  x1?: number | string;
  y1?: number | string;
  x2?: number | string;
  y2?: number | string;
}) =>
  createElement("line", {
    x1,
    y1,
    x2,
    y2,
    fill,
    stroke,
    strokeWidth,
    strokeLinecap,
    strokeLinejoin,
  });
export const LinearGradient = Stub;
export const Path = Stub;
export const Rect = ({
  x,
  y,
  width,
  height,
  rx,
  ry,
  fill,
  stroke,
  strokeWidth,
  strokeLinecap,
  strokeLinejoin,
}: SvgPresentationProps & {
  x?: number | string;
  y?: number | string;
  width?: number | string;
  height?: number | string;
  rx?: number | string;
  ry?: number | string;
}) =>
  createElement("rect", {
    x,
    y,
    width,
    height,
    rx,
    ry,
    fill,
    stroke,
    strokeWidth,
    strokeLinecap,
    strokeLinejoin,
  });
export const Stop = Stub;
export const SvgCss = Stub;
export const SvgCssUri = Stub;
export const SvgFromXml = Stub;
export const SvgUri = Stub;
// Draws an empty graphic of the icon's size, so a test can tell an icon from the space kept for it.
export const SvgXml = ({ width, height }: { width?: number; height?: number }) =>
  createElement("svg", { width, height });
export const Use = Stub;
