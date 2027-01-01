import appJson from "../app.json";
import desktopConfig from "../desktop/desktop.json";

export const AppOwnership = {
  Expo: "expo",
};

export const ExecutionEnvironment = {
  Bare: "bare",
  Standalone: "standalone",
  StoreClient: "storeClient",
};

export const UserInterfaceIdiom = {
  Handset: "handset",
  Tablet: "tablet",
  Desktop: "desktop",
  TV: "tv",
  Unsupported: "unsupported",
};

const primaryScheme = desktopConfig.urlSchemes?.[0];

// expo-linking reads executionEnvironment, linkingUri, and expoConfig.scheme
// when expo-router computes getRootURL() on a normal launch without a URL.
export default {
  executionEnvironment: ExecutionEnvironment.Bare,
  appOwnership: null,
  linkingUri: primaryScheme ? `${primaryScheme}://` : "",
  expoConfig: {
    name: appJson.name,
    ...(primaryScheme ? { scheme: primaryScheme } : {}),
  },
  manifest: null,
  manifest2: null,
  expoGoConfig: null,
  easConfig: null,
};
