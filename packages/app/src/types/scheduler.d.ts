declare module "scheduler" {
  export interface CallbackNode {
    id: number;
    callback: ((didTimeout: boolean) => unknown) | null;
    priorityLevel: number;
    startTime: number;
    expirationTime: number;
    sortIndex: number;
  }

  export const unstable_ImmediatePriority: 1;
  export const unstable_UserBlockingPriority: 2;
  export const unstable_NormalPriority: 3;
  export const unstable_IdlePriority: 5;
  export const unstable_LowPriority: 4;

  export function unstable_scheduleCallback(
    priorityLevel: number,
    callback: (didTimeout: boolean) => unknown,
    options?: { delay?: number },
  ): CallbackNode;

  export function unstable_cancelCallback(task: CallbackNode): void;
}
