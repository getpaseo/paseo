import Svg, { Path } from "react-native-svg";

interface OpenClawIconProps {
  size?: number;
  color?: string;
}

/** OpenClaw's lobster in one color: body, claws and antennae, with the eyes cut out. */
export function OpenClawIcon({ size = 16, color = "currentColor" }: OpenClawIconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 120 120" fill={color}>
      <Path
        fillRule="evenodd"
        d="M60 10C30 10 15 35 15 55C15 75 30 95 45 100L45 110L55 110L55 100C55 100 60 102 65 100L65 110L75 110L75 100C90 95 105 75 105 55C105 35 90 10 60 10ZM45 29A6 6 0 1 0 45 41A6 6 0 1 0 45 29ZM75 29A6 6 0 1 0 75 41A6 6 0 1 0 75 29Z"
      />
      <Path d="M20 45C5 40 0 50 5 60C10 70 20 65 25 55C28 48 25 45 20 45Z" />
      <Path d="M100 45C115 40 120 50 115 60C110 70 100 65 95 55C92 48 95 45 100 45Z" />
      <Path
        d="M45 15Q35 5 30 8M75 15Q85 5 90 8"
        fill="none"
        stroke={color}
        strokeWidth={6}
        strokeLinecap="round"
      />
    </Svg>
  );
}
