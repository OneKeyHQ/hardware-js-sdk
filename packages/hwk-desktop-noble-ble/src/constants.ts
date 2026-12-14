import type { ConnectorSerializedError } from '@onekeyfe/hwk-adapter-core';

/**
 * Renderer/main IPC channels shared by every third-party BLE vendor; prefixed to
 * avoid clashing with the OneKey handler (`$onekey-noble-ble-*`) in one app.
 */
export const THIRD_PARTY_BLE_CHANNELS = {
  scan: '$onekey-3p-ble-scan',
  stopScan: '$onekey-3p-ble-stop-scan',
  connect: '$onekey-3p-ble-connect',
  disconnect: '$onekey-3p-ble-disconnect',
  write: '$onekey-3p-ble-write',
  subscribe: '$onekey-3p-ble-subscribe',
  unsubscribe: '$onekey-3p-ble-unsubscribe',
  availability: '$onekey-3p-ble-availability',
  getDevice: '$onekey-3p-ble-get-device',
  readRssi: '$onekey-3p-ble-read-rssi',
  cancelPairing: '$onekey-3p-ble-cancel-pairing',
  /** push event: main → renderer with assembled BLE notification payload */
  notification: '$onekey-3p-ble-notification',
  /** push event: main → renderer when device disconnects unexpectedly */
  disconnected: '$onekey-3p-ble-disconnected',
  availabilityChanged: '$onekey-3p-ble-availability-changed',
} as const;

export type ThirdPartyBleChannel =
  (typeof THIRD_PARTY_BLE_CHANNELS)[keyof typeof THIRD_PARTY_BLE_CHANNELS];

export const THIRD_PARTY_BLE_IPC_ERROR_TYPE = 'ThirdPartyBleIpcError';

/** What a handler wrapped by `withThirdPartyBleIpcErrors` returns instead of throwing. */
export interface ThirdPartyBleIpcErrorResponse {
  type: typeof THIRD_PARTY_BLE_IPC_ERROR_TYPE;
  success: false;
  error: ConnectorSerializedError;
}

/** For the preload, which imports this entry: rethrow `response.error` when this matches. */
export function isThirdPartyBleIpcErrorResponse(
  response: unknown
): response is ThirdPartyBleIpcErrorResponse {
  if (!response || typeof response !== 'object') return false;
  const candidate = response as Partial<ThirdPartyBleIpcErrorResponse>;
  return (
    candidate.type === THIRD_PARTY_BLE_IPC_ERROR_TYPE &&
    candidate.success === false &&
    typeof candidate.error?.message === 'string'
  );
}

/** Reconnect scan window for `connect(id)`. */
export const THIRD_PARTY_BLE_SCAN_DURATION_MS = 5_000;

/** Continuous scan auto-stops this long after the last poll (reset, not accumulated). */
export const THIRD_PARTY_BLE_SCAN_IDLE_STOP_MS = 10_000;

/** Drop a device from the snapshot if it hasn't re-advertised within this window. */
export const THIRD_PARTY_BLE_DEVICE_TTL_MS = 5_000;

/** Time we'll wait for noble to reach `poweredOn` before failing init. */
export const THIRD_PARTY_BLE_POWER_ON_TIMEOUT_MS = 10_000;

/** Time an availability check waits for a fresh noble to report its first state. */
export const THIRD_PARTY_BLE_STATE_SETTLE_TIMEOUT_MS = 3_000;
