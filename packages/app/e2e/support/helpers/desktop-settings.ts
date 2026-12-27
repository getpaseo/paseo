/** The desktop app with its built-in daemon turned off, so it only connects to other hosts. */
export const DAEMONLESS_DESKTOP_SETTINGS = {
  releaseChannel: "stable",
  daemon: { manageBuiltInDaemon: false, keepRunningAfterQuit: true },
};
