/* oxlint-disable import/no-unassigned-import -- These packages install Intl and locale data by side effect. */
import { applySystemTimeZone } from "./intl-timezone";

function hasIntlApi(name) {
  return typeof globalThis.Intl?.[name] === "function";
}

/**
 * Hermes' Linux build omits Intl; only install FormatJS APIs that the runtime
 * lacks so engines with full ICU Intl (like V8) keep their native implementation
 * without loading CLDR locale or IANA timezone tables into the JS heap.
 */
export function installIntlPolyfills(getTimeZone) {
  if (!hasIntlApi("getCanonicalLocales")) {
    require("@formatjs/intl-getcanonicallocales/polyfill-force.js");
  }
  if (!hasIntlApi("Locale")) {
    require("@formatjs/intl-locale/polyfill-force.js");
  }
  if (!hasIntlApi("PluralRules")) {
    require("@formatjs/intl-pluralrules/polyfill-force.js");
    require("@formatjs/intl-pluralrules/locale-data/en.js");
  }
  if (!hasIntlApi("NumberFormat")) {
    require("@formatjs/intl-numberformat/polyfill-force.js");
    require("@formatjs/intl-numberformat/locale-data/en.js");
  }
  if (!hasIntlApi("DateTimeFormat")) {
    require("@formatjs/intl-datetimeformat/polyfill-force.js");
    require("@formatjs/intl-datetimeformat/locale-data/en.js");
    require("@formatjs/intl-datetimeformat/add-all-tz.js");
    applySystemTimeZone(getTimeZone());
  }
  if (!hasIntlApi("DisplayNames")) {
    require("@formatjs/intl-displaynames/polyfill-force.js");
    require("@formatjs/intl-displaynames/locale-data/en.js");
  }
  if (!hasIntlApi("Segmenter")) {
    require("@formatjs/intl-segmenter/polyfill-force.js");
  }
}
