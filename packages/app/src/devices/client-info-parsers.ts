import type { HelloClientInfo, HelloClientPlatform } from "@getpaseo/protocol/daemon-clients";

export interface AppClientIdentity {
  clientType: "mobile" | "browser";
  clientInfo: HelloClientInfo;
}

export interface DesktopIdentityInput {
  platform?: string;
  deviceName?: string;
  osVersion?: string;
  browserHostLabel?: string;
}

export interface WebNavigatorUserAgentData {
  platform?: string;
  brands?: ReadonlyArray<{ brand: string; version?: string }>;
}

export interface WebIdentityInput {
  userAgent?: string;
  userAgentData?: WebNavigatorUserAgentData;
}

export interface NativePlatformConstantsInput {
  Model?: string;
  Manufacturer?: string;
  Brand?: string;
  Release?: string;
  systemName?: string;
  osVersion?: string;
  interfaceIdiom?: string;
}

export interface NativeIdentityInput {
  os: string;
  version?: string | number;
  constants?: NativePlatformConstantsInput;
  deviceName?: string | null;
}

const LEGACY_WINDOW_SUFFIX_PATTERN = /\s*·\s*Window\s+\d+(?:\s*\([0-9A-Fa-f]+\))?$/;

function mapDesktopPlatform(raw: string | undefined): HelloClientPlatform {
  const normalized = raw?.toLowerCase();
  if (normalized === "darwin" || normalized === "macos") return "macos";
  if (normalized === "linux") return "linux";
  if (normalized === "win32" || normalized === "windows") return "windows";
  return "unknown";
}

function osNameForDesktopPlatform(platform: HelloClientPlatform): string | undefined {
  if (platform === "macos") return "macOS";
  if (platform === "linux") return "Linux";
  if (platform === "windows") return "Windows";
  return undefined;
}

function normalizeNonEmpty(
  value: string | null | undefined,
  maxLength: number,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, maxLength) : undefined;
}

function cleanDesktopName(desktop: DesktopIdentityInput): string | undefined {
  const explicit = normalizeNonEmpty(desktop.deviceName, 128);
  if (explicit) return explicit;
  // COMPAT(legacyBrowserHostLabel): added in v0.19.x, strip window suffix from older Electron preloads without --paseo-device-name; remove after 2027-06-15.
  const stripped = desktop.browserHostLabel?.replace(LEGACY_WINDOW_SUFFIX_PATTERN, "").trim();
  return stripped ? stripped.slice(0, 128) : undefined;
}

export function resolveDesktopClientIdentity(desktop: DesktopIdentityInput): AppClientIdentity {
  const platform = mapDesktopPlatform(desktop.platform);
  const osName = osNameForDesktopPlatform(platform);
  const name = cleanDesktopName(desktop);
  const osVersion = normalizeNonEmpty(desktop.osVersion, 48);

  return {
    clientType: "browser",
    clientInfo: {
      appKind: "desktop",
      platform,
      ...(name ? { name } : {}),
      ...(osName ? { osName } : {}),
      ...(osVersion ? { osVersion } : {}),
    },
  };
}

function parseBrowserNameFromBrands(
  brands: ReadonlyArray<{ brand: string; version?: string }> | undefined,
): string | undefined {
  if (!brands || brands.length === 0) return undefined;
  const names = brands.map((entry) => entry.brand);
  if (names.some((brand) => /Microsoft Edge/i.test(brand))) return "Edge";
  if (names.some((brand) => /Opera/i.test(brand))) return "Opera";
  if (names.some((brand) => /Brave/i.test(brand))) return "Brave";
  if (names.some((brand) => /Google Chrome/i.test(brand))) return "Chrome";
  if (names.some((brand) => /Chromium/i.test(brand))) return "Chrome";
  return undefined;
}

function parseBrowserNameFromUserAgent(userAgent: string | undefined): string | undefined {
  if (!userAgent) return undefined;
  if (/Edg(?:A|iOS)?\//.test(userAgent)) return "Edge";
  if (/OPR\//.test(userAgent)) return "Opera";
  if (/(?:Firefox|FxiOS)\//.test(userAgent)) return "Firefox";
  if (/(?:Chrome|CriOS)\//.test(userAgent) && !/Edg(?:A|iOS)?\//.test(userAgent)) return "Chrome";
  if (/Safari\//.test(userAgent) && !/(?:Chrome|CriOS)\//.test(userAgent)) return "Safari";
  return undefined;
}

function parseOsNameFromPlatformHint(platform: string | undefined): string | undefined {
  if (!platform) return undefined;
  const normalized = platform.trim().toLowerCase();
  if (normalized === "macos" || normalized === "mac os" || normalized === "macintel")
    return "macOS";
  if (normalized === "windows" || normalized === "win32") return "Windows";
  if (normalized === "linux") return "Linux";
  if (normalized === "android") return "Android";
  if (normalized === "ios") return "iOS";
  if (normalized === "chrome os" || normalized === "chromeos") return "ChromeOS";
  return undefined;
}

function parseOsNameFromUserAgent(userAgent: string | undefined): string | undefined {
  if (!userAgent) return undefined;
  if (/iPhone|iPad|iPod/.test(userAgent)) return "iOS";
  if (/Android/.test(userAgent)) return "Android";
  if (/CrOS/.test(userAgent)) return "ChromeOS";
  if (/Windows NT|Win64|WOW64/.test(userAgent)) return "Windows";
  if (/Macintosh|Mac OS X/.test(userAgent)) return "macOS";
  if (/Linux|X11/.test(userAgent)) return "Linux";
  return undefined;
}

export function resolveWebClientIdentity(input: WebIdentityInput): AppClientIdentity {
  const browserName =
    parseBrowserNameFromBrands(input.userAgentData?.brands) ??
    parseBrowserNameFromUserAgent(input.userAgent);
  const osName =
    parseOsNameFromPlatformHint(input.userAgentData?.platform) ??
    parseOsNameFromUserAgent(input.userAgent);
  const name = browserName && osName ? `${browserName} on ${osName}` : browserName;

  return {
    clientType: "browser",
    clientInfo: {
      appKind: "web",
      platform: "web",
      ...(name ? { name: name.slice(0, 128) } : {}),
      ...(browserName ? { browserName: browserName.slice(0, 48) } : {}),
      ...(osName ? { osName: osName.slice(0, 48) } : {}),
    },
  };
}

function cleanAndroidModel(
  manufacturer: string | undefined,
  model: string | undefined,
): string | undefined {
  const cleanModel = model?.trim();
  if (!cleanModel) return undefined;
  const cleanManufacturer = manufacturer?.trim();
  if (
    !cleanManufacturer ||
    cleanModel.toLowerCase().startsWith(cleanManufacturer.toLowerCase()) ||
    cleanModel.toLowerCase().startsWith("pixel")
  ) {
    return cleanModel.slice(0, 96);
  }
  const formattedManufacturer =
    cleanManufacturer === cleanManufacturer.toLowerCase()
      ? `${cleanManufacturer[0]?.toUpperCase() ?? ""}${cleanManufacturer.slice(1)}`
      : cleanManufacturer;
  return `${formattedManufacturer} ${cleanModel}`.slice(0, 96);
}

function resolveAndroidClientIdentity(
  input: NativeIdentityInput,
  explicitName: string | undefined,
): AppClientIdentity {
  const constants = input.constants;
  const deviceModel = cleanAndroidModel(
    constants?.Manufacturer ?? constants?.Brand,
    constants?.Model,
  );
  const rawVersion =
    constants?.Release ?? (input.version !== undefined ? String(input.version) : undefined);
  const osVersion = normalizeNonEmpty(rawVersion, 48);
  const name = explicitName ?? deviceModel;
  return {
    clientType: "mobile",
    clientInfo: {
      appKind: "mobile",
      platform: "android",
      osName: "Android",
      ...(osVersion ? { osVersion } : {}),
      ...(deviceModel ? { deviceModel } : {}),
      ...(name ? { name } : {}),
    },
  };
}

function resolveIosClientIdentity(
  input: NativeIdentityInput,
  explicitName: string | undefined,
): AppClientIdentity {
  const constants = input.constants;
  const isPad = constants?.interfaceIdiom === "pad";
  const deviceModel = isPad ? "iPad" : "iPhone";
  const osName = normalizeNonEmpty(constants?.systemName, 48) ?? (isPad ? "iPadOS" : "iOS");
  const rawVersion =
    constants?.osVersion ?? (input.version !== undefined ? String(input.version) : undefined);
  const osVersion = normalizeNonEmpty(rawVersion, 48);
  const name = explicitName ?? deviceModel;
  return {
    clientType: "mobile",
    clientInfo: {
      appKind: "mobile",
      platform: "ios",
      osName,
      ...(osVersion ? { osVersion } : {}),
      deviceModel,
      ...(name ? { name } : {}),
    },
  };
}

export function resolveNativeClientIdentity(input: NativeIdentityInput): AppClientIdentity {
  const explicitName = normalizeNonEmpty(input.deviceName, 128);
  if (input.os === "android") {
    return resolveAndroidClientIdentity(input, explicitName);
  }
  if (input.os === "ios") {
    return resolveIosClientIdentity(input, explicitName);
  }
  return {
    clientType: "mobile",
    clientInfo: {
      appKind: "mobile",
      platform: "unknown",
      ...(explicitName ? { name: explicitName } : {}),
    },
  };
}
