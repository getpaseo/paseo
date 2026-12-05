import { InflightBudget } from "../session/inflight-budget.js";

const MIB = 1024 * 1024;
// Bound queue overhead even when each frame carries little or no payload.
const MAX_QUEUED_FRAMES = 4096;

export const DEFAULT_SESSION_UPLOAD_LIMITS = { maxUploads: 4, maxBufferBytes: 128 * MIB };
export const DEFAULT_PRINCIPAL_UPLOAD_LIMITS = { maxUploads: 8, maxBufferBytes: 256 * MIB };

export interface UploadLimits {
  maxUploads?: number;
  maxBufferBytes?: number;
}

export interface DaemonUploadLimits {
  session: UploadLimits;
  principal: UploadLimits;
}

class UploadByteBudget {
  private used = 0;
  private queuedFrames = 0;

  constructor(
    private readonly limit: number,
    private readonly onIdle: () => void,
  ) {}

  get bufferedBytes(): number {
    return this.used;
  }

  get idle(): boolean {
    return this.queuedFrames === 0;
  }

  tryAcquire(bytes: number): boolean {
    if (this.queuedFrames >= MAX_QUEUED_FRAMES || bytes > this.limit - this.used) return false;
    this.queuedFrames++;
    this.used += bytes;
    return true;
  }

  release(bytes: number): void {
    this.used -= bytes;
    this.queuedFrames--;
    if (this.idle) this.onIdle();
  }
}

export class UploadBudget {
  readonly open: InflightBudget;
  readonly buffer: UploadByteBudget;

  constructor(limits: Required<UploadLimits>, onIdle: () => void = () => {}) {
    this.open = new InflightBudget(limits.maxUploads, onIdle);
    this.buffer = new UploadByteBudget(limits.maxBufferBytes, onIdle);
  }

  get idle(): boolean {
    return this.open.idle && this.buffer.idle;
  }
}
