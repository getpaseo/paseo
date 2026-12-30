export function setDefaultTimeZone(timeZone) {
  // macOS uses the IANA alias GMT. FormatJS's timezone data omits that alias;
  // normalize it at the polyfill boundary while preserving other system zones.
  Intl.DateTimeFormat.__setDefaultTimeZone(timeZone.toUpperCase() === "GMT" ? "UTC" : timeZone);
}

/**
 * Installs the host timezone at startup, falling back to UTC if the OS reports
 * a POSIX TZ rule or localtime path that FormatJS cannot resolve.
 */
export function applySystemTimeZone(timeZone) {
  try {
    setDefaultTimeZone(timeZone);
    return timeZone.toUpperCase() === "GMT" ? "UTC" : timeZone;
  } catch {
    setDefaultTimeZone("UTC");
    return "UTC";
  }
}
