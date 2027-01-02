export interface WakeAdapter {
  activate(tag: string): Promise<void>;
  deactivate(tag: string): Promise<void>;
}

export type AcquireRecordingWake = () => () => Promise<void>;

export function createRecordingWake(wake: WakeAdapter): AcquireRecordingWake {
  let sequence = 0;
  return function acquire() {
    sequence += 1;
    const tag = `paseo:dictation:${sequence}`;
    const activation = wake.activate(tag).then(
      () => true,
      () => false,
    );
    return async () => {
      if (await activation) {
        await wake.deactivate(tag).catch(() => undefined);
      }
    };
  };
}
