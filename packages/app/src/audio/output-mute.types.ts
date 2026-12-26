export interface OutputMute {
  readonly isSupported: boolean;
  mute(claimId?: string): Promise<void>;
  restore(claimId?: string): Promise<void>;
}
