import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

export function createProtocolV2Deadline(timeoutMs?: number): number | undefined {
  return timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
}

export function getRemainingProtocolV2TimeoutMs(deadlineAt: number): number {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    throw ERRORS.TypedError(HardwareErrorCode.BleTimeoutError, 'Operation timed out.');
  }
  return remaining;
}

export async function runWithProtocolV2Deadline<T>(
  task: Promise<T> | (() => Promise<T>),
  deadlineAt?: number
): Promise<T> {
  if (typeof task !== 'function') {
    // Observe any pre-created promise before deadline checks can throw synchronously.
    task.catch(() => undefined);
  }
  if (deadlineAt === undefined) {
    return typeof task === 'function' ? task() : task;
  }
  const remaining = getRemainingProtocolV2TimeoutMs(deadlineAt);
  const promise = typeof task === 'function' ? task() : task;
  promise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(ERRORS.TypedError(HardwareErrorCode.BleTimeoutError, 'Operation timed out.'));
      }, remaining);
    });
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
