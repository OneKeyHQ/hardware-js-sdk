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
  promise: Promise<T>,
  deadlineAt?: number
): Promise<T> {
  if (deadlineAt === undefined) {
    return promise;
  }
  const remaining = getRemainingProtocolV2TimeoutMs(deadlineAt);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Observe the underlying promise in case the deadline settles the race first.
  promise.catch(() => undefined);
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
