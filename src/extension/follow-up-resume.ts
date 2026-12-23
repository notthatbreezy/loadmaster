/**
 * Post-settlement follow-up resume scheduler.
 *
 * When a gate resolution arrives while the current workflow attempt is still
 * running or settling into `"paused"`, we record the run as needing a follow-up
 * resume and poll at capped exponential backoff (`Math.min(25 * 2 ** attempt, 1000)` ms)
 * while the attempt is busy or the SDK still reports `status === "running"`.
 * Polling continues until the resume is admitted, the pending gate is consumed,
 * the run reaches a terminal/unresumable state, `dispose()` is called, or
 * consecutive unexpected errors hit `maxConsecutiveErrors`.
 */

export const DEFAULT_MAX_CONSECUTIVE_ERRORS = 10;
export const DEFAULT_BASE_BACKOFF_MS = 25;
export const DEFAULT_MAX_BACKOFF_MS = 1000;

export interface FollowUpResumeDeps {
  readonly isStillNeeded: (runId: string) => boolean;
  readonly isAttemptBusy: (runId: string) => boolean;
  readonly getSdkStatus: (runId: string) => Promise<{ status: string; canResume: boolean } | null>;
  readonly resumeRun: (runId: string) => Promise<{ status: string }>;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxConsecutiveErrors?: number;
}

export class FollowUpResumeController {
  private readonly pendingRuns = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxConsecutiveErrors: number;
  private disposed = false;

  constructor(private readonly deps: FollowUpResumeDeps) {
    this.baseBackoffMs = deps.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = deps.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.maxConsecutiveErrors = deps.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS;
  }

  markPending(runId: string): void {
    if (this.disposed) return;
    this.pendingRuns.add(runId);
  }

  hasPending(runId: string): boolean {
    return this.pendingRuns.has(runId);
  }

  clear(runId: string): void {
    this.pendingRuns.delete(runId);
    const timer = this.timers.get(runId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(runId);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.pendingRuns.clear();
  }

  schedule(runId: string): void {
    if (this.disposed) return;
    if (this.timers.has(runId)) return;
    if (!this.deps.isStillNeeded(runId)) {
      this.clear(runId);
      return;
    }
    this.pendingRuns.add(runId);
    this.scheduleAttempt(runId, 0, 0);
  }

  private nextDelayMs(attempt: number): number {
    // Cap exponent so 2 ** attempt never overflows even after long running periods
    const exp = Math.min(attempt, 20);
    return Math.min(this.baseBackoffMs * 2 ** exp, this.maxBackoffMs);
  }

  private scheduleAttempt(runId: string, attempt: number, consecutiveErrors: number): void {
    if (this.disposed || !this.pendingRuns.has(runId)) {
      this.timers.delete(runId);
      return;
    }
    const delayMs = this.nextDelayMs(attempt);
    const timer = setTimeout(() => {
      this.timers.delete(runId);
      void this.runAttempt(runId, attempt, consecutiveErrors);
    }, delayMs);
    this.timers.set(runId, timer);
  }

  private async runAttempt(
    runId: string,
    attempt: number,
    consecutiveErrors: number,
  ): Promise<void> {
    if (this.disposed || !this.pendingRuns.has(runId)) return;
    if (!this.deps.isStillNeeded(runId)) {
      this.clear(runId);
      return;
    }
    if (this.deps.isAttemptBusy(runId)) {
      this.scheduleAttempt(runId, attempt + 1, 0);
      return;
    }

    let sdk: { status: string; canResume: boolean } | null;
    try {
      sdk = await this.deps.getSdkStatus(runId);
    } catch {
      const nextErrors = consecutiveErrors + 1;
      if (nextErrors >= this.maxConsecutiveErrors) {
        this.clear(runId);
        return;
      }
      this.scheduleAttempt(runId, attempt + 1, nextErrors);
      return;
    }

    if (this.disposed || !this.pendingRuns.has(runId) || !this.deps.isStillNeeded(runId)) {
      this.clear(runId);
      return;
    }
    if (!sdk || sdk.status === "running") {
      // Keep polling indefinitely at capped backoff while the SDK is still running/settling.
      this.scheduleAttempt(runId, attempt + 1, 0);
      return;
    }
    if (!sdk.canResume) {
      this.clear(runId);
      return;
    }

    try {
      await this.deps.resumeRun(runId);
      this.clear(runId);
    } catch {
      const nextErrors = consecutiveErrors + 1;
      if (
        !this.disposed &&
        this.pendingRuns.has(runId) &&
        this.deps.isStillNeeded(runId) &&
        nextErrors < this.maxConsecutiveErrors
      ) {
        this.scheduleAttempt(runId, attempt + 1, nextErrors);
      } else {
        this.clear(runId);
      }
    }
  }
}
