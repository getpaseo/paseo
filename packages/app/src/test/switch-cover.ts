import type { SwitchCover } from "@/mobile-panels/workspace-switch";

/** A switch cover that logs what it is told, as `show:1`, `lift:1` or `force-lift:1`. */
export function createRecordingSwitchCover(log: string[] = []): SwitchCover & { log: string[] } {
  return {
    log,
    show: (id) => {
      log.push(`show:${id}`);
    },
    requestLift: (id) => {
      log.push(`lift:${id}`);
    },
    forceLift: (id) => {
      log.push(`force-lift:${id}`);
    },
  };
}
