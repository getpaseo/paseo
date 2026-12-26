import { createElement } from "react";

const Stub = () => null;

export default Stub;
export const Circle = Stub;
export const Defs = Stub;
export const G = Stub;
export const Line = Stub;
export const LinearGradient = Stub;
export const Path = Stub;
export const Rect = Stub;
export const Stop = Stub;
export const SvgCss = Stub;
export const SvgCssUri = Stub;
export const SvgFromXml = Stub;
export const SvgUri = Stub;
// Draws an empty graphic of the icon's size, so a test can tell an icon from the space kept for it.
export const SvgXml = ({ width, height }: { width?: number; height?: number }) =>
  createElement("svg", { width, height });
export const Use = Stub;
