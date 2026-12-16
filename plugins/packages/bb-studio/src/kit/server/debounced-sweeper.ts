/**
 * Single-flight async sweep with a debounced trigger. Concurrent `sweep()`
 * calls share the in-flight promise; `later()` resets the timer so bursts
 * collapse into one run; `dispose()` cancels any pending timer.
 */
export class DebouncedSweeper<T = void> {
  private running: Promise<T> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly run: () => Promise<T>,
    private readonly options: { delayMs: number; onError?: (error: unknown) => void },
  ) {}

  /** Schedules a sweep after `delayMs`, resetting any pending timer. */
  later(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.sweep().catch((error) => this.options.onError?.(error));
    }, this.options.delayMs);
  }

  /** Runs once, sharing the in-flight promise when already running. */
  sweep(): Promise<T> {
    this.running ??= this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Cancels any pending scheduled sweep. */
  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
