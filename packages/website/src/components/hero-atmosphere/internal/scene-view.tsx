import { type RefObject, useEffect, useRef } from "react";
import { Foliage, SCENE } from "./foliage-view";
import { type KeepClear, UNDERSTORY_ATTR, startUnderstory } from "./motion";
import {
  BODY_PATHS,
  BUTTERFLY_VIEWBOX,
  WING_ANGLES,
  WING_PAINTS,
  type WingPaint,
  type WingSide,
  projectWing,
} from "./wings";

/** How one layer of the wing is painted. */
interface WingStroke {
  fill: string;
  stroke?: string;
  width?: string;
  opacity?: number;
}

const WING_STROKE: Record<WingPaint, WingStroke> = {
  "hind-fill": { fill: "currentColor", opacity: 0.07 },
  "fore-fill": { fill: "currentColor", opacity: 0.11 },
  "hind-line": { fill: "none", stroke: "currentColor", width: "1px", opacity: 0.8 },
  "fore-line": { fill: "none", stroke: "currentColor", width: "1px" },
  vein: { fill: "none", stroke: "currentColor", width: "0.6px", opacity: 0.5 },
};

const VIEWBOX = `${BUTTERFLY_VIEWBOX.x} ${BUTTERFLY_VIEWBOX.y} ${BUTTERFLY_VIEWBOX.width} ${BUTTERFLY_VIEWBOX.height}`;

interface UnderstorySceneProps {
  headlineRef: RefObject<HTMLElement | null>;
  mockupRef: RefObject<HTMLElement | null>;
  animate: boolean;
}

export default function UnderstoryScene({ headlineRef, mockupRef, animate }: UnderstorySceneProps) {
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    const headline = headlineRef.current;
    if (!host || !headline) {
      return undefined;
    }
    const keepClear: KeepClear = { headline, mockup: mockupRef.current };
    return startUnderstory(host, SCENE, keepClear, { animate });
  }, [animate, headlineRef, mockupRef]);

  return (
    <div ref={hostRef} className="understory" aria-hidden="true">
      <Foliage />
      <div className="understory-top-fade" />
      {SCENE.butterflies.map((butterfly, index) => (
        <ButterflyElement key={butterfly.perch} index={index} size={butterfly.size} />
      ))}
    </div>
  );
}

const REST_WINGS: Record<WingSide, string[]> = {
  left: projectWing(WING_ANGLES.rest, "left"),
  right: projectWing(WING_ANGLES.rest, "right"),
};

function ButterflyElement({ index, size }: { index: number; size: number }) {
  const attributes = { [UNDERSTORY_ATTR.butterfly]: index };
  return (
    <div {...attributes} className="understory-butterfly">
      <svg
        viewBox={VIEWBOX}
        width={size}
        height={(size * BUTTERFLY_VIEWBOX.height) / BUTTERFLY_VIEWBOX.width}
      >
        <Wing side="left" />
        <Wing side="right" />
        <path
          d={BODY_PATHS.antennae}
          fill="none"
          stroke="currentColor"
          strokeWidth="0.6px"
          strokeLinecap="round"
          opacity={0.8}
          vectorEffect="non-scaling-stroke"
        />
        <path
          d={BODY_PATHS.body}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.15px"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </div>
  );
}

function Wing({ side }: { side: WingSide }) {
  const attributes = { [UNDERSTORY_ATTR.wing]: side };
  return (
    <g {...attributes}>
      {WING_PAINTS.map((paint, i) => {
        const look = WING_STROKE[paint];
        return (
          <path
            key={paint}
            d={REST_WINGS[side][i]}
            fill={look.fill}
            stroke={look.stroke}
            strokeWidth={look.width}
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity={look.opacity}
            vectorEffect="non-scaling-stroke"
          />
        );
      })}
    </g>
  );
}
