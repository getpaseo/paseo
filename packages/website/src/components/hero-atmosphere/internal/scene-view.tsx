import { type CSSProperties, type RefObject, useEffect, useRef } from "react";
import { type KeepClear, UNDERSTORY_ATTR, startUnderstory } from "./motion";
import { CLEARING, type Layer, type SceneSpray, understoryScene } from "./scene";
import {
  BODY_PATHS,
  BUTTERFLY_VIEWBOX,
  WING_ANGLES,
  WING_PAINTS,
  type WingPaint,
  type WingSide,
  projectWing,
} from "./wings";

// The scene is generated once, when this chunk loads in the browser.
const SCENE = understoryScene();
const LAYERS: Layer[] = ["far", "mid", "near"];
/** Inline style that also sets CSS custom properties, which `CSSProperties` does not list. */
type StyleWithVariables = CSSProperties & Record<`--${string}`, string>;

const FOLIAGE_STYLE: StyleWithVariables = {
  "--clearing-rx": `${CLEARING.radiusX}px`,
  "--clearing-ry": `${CLEARING.radiusY}px`,
  "--clearing-cy": `${CLEARING.centerY}px`,
};

interface SprayView {
  index: number;
  spray: SceneSpray;
  style: CSSProperties;
  svg: { __html: string };
  perchStyles: Map<string, CSSProperties>;
}

const SPRAYS_BY_LAYER = new Map<Layer, SprayView[]>(
  LAYERS.map((layer) => [
    layer,
    SCENE.sprays.flatMap((spray, index) =>
      spray.layer === layer
        ? [
            {
              index,
              spray,
              style: sprayStyle(spray),
              svg: { __html: spray.svg },
              perchStyles: new Map(spray.perches.map((p) => [p.id, { left: p.x, top: p.y }])),
            },
          ]
        : [],
    ),
  ]),
);

function sprayStyle(spray: SceneSpray): StyleWithVariables {
  return {
    left: spray.left,
    top: spray.top,
    "--sway": `${spray.sway.degrees}deg`,
    "--sway-duration": `${spray.sway.duration}s`,
    "--sway-delay": `${spray.sway.delay}s`,
    "--drift-duration": `${spray.sway.driftDuration}s`,
  };
}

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
    <div ref={hostRef} className="understory" aria-hidden="true" data-testid="hero-atmosphere">
      <div className="understory-foliage" style={FOLIAGE_STYLE}>
        {LAYERS.map((layer) => (
          <div key={layer} className={`understory-layer understory-${layer}`}>
            {SPRAYS_BY_LAYER.get(layer)?.map((view) => (
              <SprayElement key={view.index} view={view} />
            ))}
          </div>
        ))}
      </div>
      <div className="understory-top-fade" />
      {SCENE.butterflies.map((butterfly, index) => (
        <ButterflyElement key={butterfly.perch} index={index} size={butterfly.size} />
      ))}
    </div>
  );
}

function SprayElement({ view }: { view: SprayView }) {
  const attributes = { [UNDERSTORY_ATTR.spray]: view.index };
  return (
    <div {...attributes} className="understory-spray" style={view.style}>
      <svg
        width="1"
        height="1"
        overflow="visible"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
        dangerouslySetInnerHTML={view.svg}
      />
      {view.spray.perches.map((perch) => (
        <i
          key={perch.id}
          {...{ [UNDERSTORY_ATTR.perch]: perch.id }}
          className="understory-perch"
          style={view.perchStyles.get(perch.id)}
        />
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
    <div {...attributes} className="understory-butterfly" data-testid="hero-butterfly">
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
