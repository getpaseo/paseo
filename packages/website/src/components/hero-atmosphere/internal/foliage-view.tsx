import type { CSSProperties } from "react";
import { UNDERSTORY_ATTR } from "./motion";
import { CLEARING, type Layer, type SceneSpray, understoryScene } from "./scene";

// The scene is generated once, when this chunk loads in the browser.
export const SCENE = understoryScene();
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
    SCENE.sprays.flatMap((spray, index) => {
      if (spray.layer !== layer) {
        return [];
      }
      return [
        {
          index,
          spray,
          style: sprayStyle(spray),
          svg: { __html: spray.svg },
          perchStyles: new Map(spray.perches.map((p) => [p.id, { left: p.x, top: p.y }])),
        },
      ];
    }),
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

/** The sprays in three depths, cleared around the hero's words. */
export function Foliage() {
  return (
    <div className="understory-foliage" style={FOLIAGE_STYLE}>
      {LAYERS.map((layer) => (
        <div key={layer} className={`understory-layer understory-${layer}`}>
          {SPRAYS_BY_LAYER.get(layer)?.map((view) => (
            <SprayElement key={view.index} view={view} />
          ))}
        </div>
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
