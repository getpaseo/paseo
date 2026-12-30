import type { ComponentType } from "react";

interface SceneModule<Props> {
  default: ComponentType<Props>;
}

/**
 * The downloaded scene, or one that draws nothing if the download fails. Suspense covers only a
 * pending import: a rejected one reaches the route's error boundary, and the decoration would take
 * the headline and the download buttons down with it.
 */
export function sceneOrNothing<Props>(
  download: () => Promise<SceneModule<Props>>,
): Promise<SceneModule<Props>> {
  return download().catch(() => ({ default: NoScene }));
}

function NoScene() {
  return null;
}
