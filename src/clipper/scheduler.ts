export function parseIntervalMs(input: string): number {
  const match = input.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/);
  if (!match) {
    throw new Error(`Invalid interval "${input}". Use formats like "30m", "6h", "1d".`);
  }
  const value = Number.parseFloat(match[1]);
  const unit = match[2] ?? "m";
  const multipliers: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
  };
  const ms = Math.round(value * multipliers[unit]);
  if (!Number.isFinite(ms) || ms < 1000) {
    throw new Error(`Interval must be at least 1s (got "${input}").`);
  }
  return ms;
}

export interface DaemonController {
  stop: () => void;
}

export function startIntervalDaemon(
  intervalMs: number,
  task: () => Promise<void>,
  onError?: (err: unknown) => void,
): DaemonController {
  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const scheduleNext = () => {
    if (stopped) return;
    timer = setTimeout(runOnce, intervalMs);
  };

  const runOnce = async () => {
    if (stopped || running) return;
    running = true;
    try {
      await task();
    } catch (err) {
      if (onError) onError(err);
      else console.error("[daemon] error:", err);
    } finally {
      running = false;
      scheduleNext();
    }
  };

  void runOnce();

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
