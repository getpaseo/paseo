import { SvgPathIcon, type SvgPathIconProps } from "./svg-path-icon";

const NPM_PATH =
  "M1.75 0h20.5A1.75 1.75 0 0 1 24 1.75v20.5A1.75 1.75 0 0 1 22.25 24H1.75A1.75 1.75 0 0 1 0 22.25V1.75A1.75 1.75 0 0 1 1.75 0zM5 5v14h7V9h4v10h3V5z";

/** The viewBox insets the solid square, so it weighs the same as the outline icons beside it. */
export function NpmIcon(props: SvgPathIconProps) {
  return <SvgPathIcon {...props} path={NPM_PATH} viewBox="-2 -2 28 28" />;
}
