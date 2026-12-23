import { CronExpressionParser } from "cron-parser";

export type ScheduleState =
  | { readonly kind: "absent" }
  | {
      readonly kind: "armed";
      readonly mode: "interval" | "cron";
      readonly expression: string;
      readonly timezone?: string;
      readonly nextTickAt: string;
    }
  | {
      readonly kind: "stopped";
      readonly stoppedAt: string;
      readonly reason: string;
    };

export interface WaitTarget {
  readonly mode: "interval" | "cron";
  readonly expression: string;
  readonly timezone?: string;
  readonly targetAtMs: number;
  readonly targetAtIso: string;
  readonly delayMs: number;
}

export function validateTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Compute the next strictly-future tick instant for either an interval (seconds)
 * or a 5-field cron expression with explicit IANA timezone.
 *
 * Missed ticks during long work, pause, or downtime are skipped automatically
 * because the next instant is always computed strictly after `nowMs`.
 *
 * DST policy (from cron-parser): skipped local times during spring-forward are
 * skipped; repeated local times during fall-back fire once on the first
 * occurrence.
 */
export function computeNextWaitTarget(
  spec: {
    readonly seconds?: unknown;
    readonly minutes?: unknown;
    readonly cron?: unknown;
    readonly timezone?: unknown;
  },
  nowMs: number = Date.now(),
): { ok: true; target: WaitTarget } | { ok: false; error: string } {
  const modeCount =
    (spec.seconds !== undefined ? 1 : 0) +
    (spec.minutes !== undefined ? 1 : 0) +
    (spec.cron !== undefined ? 1 : 0);
  if (modeCount > 1) {
    return {
      ok: false,
      error: 'Wait state cannot specify more than one of "seconds", "minutes", or "cron".',
    };
  }

  if (spec.seconds !== undefined) {
    if (typeof spec.seconds !== "number" || !Number.isFinite(spec.seconds) || spec.seconds < 0) {
      return {
        ok: false,
        error: `Invalid wait "seconds" value (${typeof spec.seconds}): ${String(spec.seconds)}. Must be a non-negative finite number.`,
      };
    }
    const delayMs = Math.round(spec.seconds * 1000);
    const targetAtMs = nowMs + delayMs;
    return {
      ok: true,
      target: {
        mode: "interval",
        expression: `${spec.seconds}s`,
        targetAtMs,
        targetAtIso: new Date(targetAtMs).toISOString(),
        delayMs,
      },
    };
  }

  if (spec.minutes !== undefined) {
    if (typeof spec.minutes !== "number" || !Number.isFinite(spec.minutes) || spec.minutes < 0) {
      return {
        ok: false,
        error: `Invalid wait "minutes" value (${typeof spec.minutes}): ${String(spec.minutes)}. Must be a non-negative finite number.`,
      };
    }
    const delayMs = Math.round(spec.minutes * 60 * 1000);
    const targetAtMs = nowMs + delayMs;
    return {
      ok: true,
      target: {
        mode: "interval",
        expression: `${spec.minutes}m`,
        targetAtMs,
        targetAtIso: new Date(targetAtMs).toISOString(),
        delayMs,
      },
    };
  }

  if (spec.cron !== undefined) {
    if (typeof spec.cron !== "string") {
      return {
        ok: false,
        error: `Invalid wait "cron" value (${typeof spec.cron}): expected a 5-field cron string.`,
      };
    }
    const trimmed = spec.cron.trim();
    const fields = trimmed.split(/\s+/);
    if (fields.length !== 5) {
      return {
        ok: false,
        error: `Cron expression "${trimmed}" must be a standard 5-field expression (minute hour day-of-month month day-of-week).`,
      };
    }
    if (spec.timezone !== undefined && typeof spec.timezone !== "string") {
      return {
        ok: false,
        error: `Invalid wait "timezone" value (${typeof spec.timezone}): expected an IANA timezone string.`,
      };
    }
    const tz = spec.timezone?.trim() || "UTC";
    if (!validateTimezone(tz)) {
      return { ok: false, error: `Invalid IANA timezone "${tz}".` };
    }
    try {
      const interval = CronExpressionParser.parse(trimmed, {
        currentDate: new Date(nowMs),
        tz,
      });
      const next = interval.next().toDate();
      const targetAtMs = next.getTime();
      const delayMs = Math.max(0, targetAtMs - nowMs);
      return {
        ok: true,
        target: {
          mode: "cron",
          expression: trimmed,
          timezone: tz,
          targetAtMs,
          targetAtIso: next.toISOString(),
          delayMs,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: `Invalid cron expression "${trimmed}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return { ok: false, error: "Wait specification requires either seconds or cron." };
}

export class WaitAbortedError extends Error {
  readonly code = "wait_aborted";
  constructor(message = "Wait cancelled by signal.") {
    super(message);
    this.name = "AbortError";
  }
}

/**
 * Cooperative sleep that honors AbortSignal, checks an optional stop predicate
 * (e.g. schedule.stop from owning session), and emits 1Hz countdown ticks.
 */
export async function sleepUntil(
  targetAtMs: number,
  options: {
    readonly signal?: AbortSignal;
    readonly isStopped?: () => boolean;
    readonly shouldWakeEarly?: () => boolean;
    readonly onTick?: (remainingSeconds: number) => void;
    readonly now?: () => number;
  } = {},
): Promise<"elapsed" | "schedule_stopped"> {
  const now = options.now ?? (() => Date.now());
  const { signal, isStopped, shouldWakeEarly, onTick } = options;

  if (signal?.aborted) {
    throw new WaitAbortedError();
  }
  if (isStopped?.()) {
    return "schedule_stopped";
  }
  if (shouldWakeEarly?.()) {
    onTick?.(0);
    return "elapsed";
  }

  while (true) {
    const remainingMs = targetAtMs - now();
    if (remainingMs <= 0) {
      onTick?.(0);
      return "elapsed";
    }

    onTick?.(Math.ceil(remainingMs / 1000));
    const sliceMs = Math.min(remainingMs, 1000);

    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new WaitAbortedError());
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(new WaitAbortedError());
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, sliceMs);
      signal?.addEventListener("abort", onAbort, { once: true });
    });

    if (isStopped?.()) {
      return "schedule_stopped";
    }
    if (shouldWakeEarly?.()) {
      onTick?.(0);
      return "elapsed";
    }
  }
}
