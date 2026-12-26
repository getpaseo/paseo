import {
  resolvePillMaterial,
  type PillGroupProps,
  type PillMaterial,
  type PillSurfaceProps,
  type PillTone,
} from "./pill-surface-model";
import { SolidPillGroup, SolidPillSurface } from "./pill-surface.solid";

export {
  resolvePillMaterial,
  type PillGroupProps,
  type PillMaterial,
  type PillSurfaceProps,
  type PillTone,
};

/** Current runtime pill surface material (`"solid"` on Android, web, Electron, and GPUI). */
export function getPillMaterial(): PillMaterial {
  return resolvePillMaterial(false);
}

/** Rounded surface behind floating buttons, capsules, and launcher pills. */
export const PillSurface = SolidPillSurface;

/** Groups adjacent pill surfaces; renders a plain `View` off iOS 26+. */
export const PillGroup = SolidPillGroup;
