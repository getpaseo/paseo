export interface OutputMute {
  readonly isSupported: boolean;
  mute(): Promise<void>;
  restore(): Promise<void>;
}
