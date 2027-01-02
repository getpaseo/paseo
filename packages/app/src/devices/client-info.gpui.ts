import { Platform, TurboModuleRegistry } from "react-native";
import {
  resolveDesktopClientIdentity,
  type AppClientIdentity,
  type NativePlatformConstantsInput,
} from "./client-info-parsers";

export interface GpuiPaseoDesktopIdentityModule {
  hostname?(): string;
}

export interface GpuiClientIdentityDeps {
  getPlatformOS: () => string;
  getPlatformVersion: () => string | number | undefined;
  getPlatformConstants: () => NativePlatformConstantsInput | undefined;
  getPaseoDesktopModule: () => GpuiPaseoDesktopIdentityModule | null;
}

const DEFAULT_GPUI_IDENTITY_DEPS: GpuiClientIdentityDeps = {
  getPlatformOS: () => Platform.OS,
  getPlatformVersion: () => Platform.Version,
  getPlatformConstants: () => Platform.constants as NativePlatformConstantsInput | undefined,
  getPaseoDesktopModule: () =>
    TurboModuleRegistry.get("PaseoDesktop") as GpuiPaseoDesktopIdentityModule | null,
};

function normalizeNonEmpty(value: string | number | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readOsVersion(deps: GpuiClientIdentityDeps): string | undefined {
  const constants = deps.getPlatformConstants();
  return normalizeNonEmpty(constants?.osVersion) ?? normalizeNonEmpty(deps.getPlatformVersion());
}

function readHostname(deps: GpuiClientIdentityDeps): string | undefined {
  const desktop = deps.getPaseoDesktopModule();
  if (!desktop?.hostname) return undefined;
  return normalizeNonEmpty(desktop.hostname());
}

export function resolveAppClientIdentity(
  deps: GpuiClientIdentityDeps = DEFAULT_GPUI_IDENTITY_DEPS,
): AppClientIdentity {
  return resolveDesktopClientIdentity({
    platform: deps.getPlatformOS(),
    deviceName: readHostname(deps),
    osVersion: readOsVersion(deps),
  });
}
