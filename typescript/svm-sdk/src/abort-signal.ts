/**
 * Abort signal that fires after `timeoutMs`, or immediately when `parent`
 * aborts (so cancelling the caller also cancels the in-flight request). A
 * parent abort carries the parent's reason through unchanged; a timeout aborts
 * with the default AbortError.
 * Composed manually to stay usable on runtimes that lack
 * `AbortSignal.timeout`/`AbortSignal.any`. `dispose` clears the timer and
 * detaches the parent listener so nothing lingers between attempts.
 */
export function createTimeoutSignal(
  timeoutMs: number,
  parent?: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = (): void => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason);
    } else {
      parent.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const dispose = (): void => {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onParentAbort);
  };
  return { signal: controller.signal, dispose };
}
