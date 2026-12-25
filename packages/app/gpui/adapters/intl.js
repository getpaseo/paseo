import { installIntlPolyfills } from "./intl-polyfill";

installIntlPolyfills(() => require("../desktop/src/NativePaseoDesktop").default.timezone());
