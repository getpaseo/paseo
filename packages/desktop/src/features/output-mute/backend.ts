/** Mutes the default output of this machine. Calls do not overlap. */
export interface OutputMuteBackend {
  /**
   * Settles once the request has been applied. Unmuting only undoes what this backend muted, and
   * may finish later for a headset profile that is not active at the moment.
   */
  setDesiredMuted(desiredMuted: boolean): Promise<void>;
}

export interface OutputMuteLog {
  info(message: string): void;
  warn(message: string, details?: unknown): void;
}

export interface OutputMuteTransition {
  action: string;
  desiredMuted: boolean;
  deviceId: number | string;
  /** Names one independently muted output. A Bluetooth headset has one per profile. */
  profileKey: string;
  observedMuted: boolean | null;
  ownedProfiles: string[];
}

export function logTransition(log: OutputMuteLog, transition: OutputMuteTransition): void {
  const { action, desiredMuted, deviceId, profileKey, observedMuted, ownedProfiles } = transition;
  const details = { desiredMuted, deviceId, profileKey, observedMuted, ownedProfiles };
  log.info(`[output-mute] ${action} ${JSON.stringify(details)}`);
}
