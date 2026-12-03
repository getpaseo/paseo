import Svg, { Circle, Ellipse } from "react-native-svg";

interface AtomCodeIconProps {
  size?: number;
  color?: string;
}

export function AtomCodeIcon({ size = 16, color = "currentColor" }: AtomCodeIconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 64 64" fill={color}>
      <Circle cx={32} cy={32} r={32} />
      <Ellipse
        cx={32}
        cy={32}
        rx={20}
        ry={8.5}
        fill="none"
        stroke="#ffffff"
        strokeWidth={3.5}
        transform="rotate(-30 32 32)"
      />
      <Ellipse
        cx={32}
        cy={32}
        rx={20}
        ry={8.5}
        fill="none"
        stroke="#ffffff"
        strokeWidth={3.5}
        transform="rotate(30 32 32)"
      />
      <Circle cx={32} cy={32} r={5.5} fill="#ffffff" />
    </Svg>
  );
}
