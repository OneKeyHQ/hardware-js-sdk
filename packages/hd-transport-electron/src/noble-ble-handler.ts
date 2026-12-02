/*
 * Noble BLE Handler for Electron Main Process
 * Handles BLE communication using Noble library
 */

/* eslint-disable @typescript-eslint/no-var-requires, import/no-extraneous-dependencies */

import {
  EBleDisconnectReason,
  EOneKeyBleMessageKeys,
  ERRORS,
  HardwareErrorCode,
  HardwareErrorCodeMessage,
  ONEKEY_NOTIFY_CHARACTERISTIC_UUID,
  ONEKEY_SERVICE_UUID,
  ONEKEY_WRITE_CHARACTERISTIC_UUID,
  createKnownBleUuidAliases,
  hasOnekeyCommunicationService,
  isOnekeyBluetoothDevice,
  isPro2FamilyBleName,
  matchesKnownBleUuid,
  parseOnekeyBleColorCode,
  wait,
} from '@onekeyfe/hd-shared';
import pRetry from 'p-retry';

import { resolveBlePacketCapacity, resolveNobleAttMtu } from './ble-packet-capacity';
import { safeLog } from './types/noble-extended';
import { runBleCallbackOperation, softRefreshSubscription } from './ble-ops';
import {
  NOBLE_BLE_SUBSCRIBE_TIMEOUT_MS,
  NOBLE_BLE_TARGETED_SCAN_TIMEOUT_MS,
} from './noble-ble-timeouts';

import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import type { Characteristic, Peripheral, Service } from '@stoprocent/noble';
import type { NobleBleIpcErrorResponse, NobleBleWriteOptions } from './types/desktop-api';
import type { CharacteristicPair, DeviceInfo, Logger, NobleModule } from './types/noble-extended';

// Noble will be dynamically imported to avoid bundling issues
let noble: NobleModule | null = null;
let logger: Logger | null = null;
let disposing = false;
let nativeReleased = false;
let disposePromise: Promise<void> | undefined;
let windowCleanup: Promise<void> | undefined;
let removeIpcHandlers: (() => void) | undefined;
const pendingCancellations = new Set<() => void>();
const pendingEnumerations = new Set<() => Promise<void>>();

type NativeConnectKind = 'direct' | 'peripheral';

type NativeConnectRequest = {
  deviceId: string;
  attemptId: number;
  kind: NativeConnectKind;
  peripheral?: Peripheral;
  cancelled: boolean;
  settled: Promise<void>;
  cancel: (disconnectError?: Error) => void;
};

let nextNativeConnectAttemptId = 0;
const nativeConnectRequests = new Map<string, Map<number, NativeConnectRequest>>();
const lateConnectGuards = new Map<string, { attemptId: number; cleanup: () => void }>();

function clearLateConnectGuard(deviceId: string): void {
  const existing = lateConnectGuards.get(deviceId);
  if (!existing) return;
  lateConnectGuards.delete(deviceId);
  existing.cleanup();
}

function clearAllLateConnectGuards(): void {
  for (const id of Array.from(lateConnectGuards.keys())) {
    clearLateConnectGuard(id);
  }
}

/**
 * Noble's cancelConnect() consumes the exclusive connect listener immediately.
 * If the OS still delivers a racing didConnectPeripheral after cancellation,
 * catch it on the event emitter and tear it down by peripheral or by device ID.
 */
function armLateConnectGuard(deviceId: string, attemptId: number, peripheral?: Peripheral): void {
  clearLateConnectGuard(deviceId);
  if (disposing || nativeReleased) return;
  const nobleInstance = noble;
  const connectEvent = `connect:${deviceId}` as const;

  let active = true;
  const cleanup = () => {
    if (!active) return;
    active = false;
    if (lateConnectGuards.get(deviceId)?.attemptId === attemptId) {
      lateConnectGuards.delete(deviceId);
    }
    if (nobleInstance && typeof nobleInstance.removeListener === 'function') {
      nobleInstance.removeListener(connectEvent, onLateConnect);
    }
    if (peripheral && typeof peripheral.removeListener === 'function') {
      peripheral.removeListener('connect', onLateConnect);
    }
  };

  const onLateConnect = (error?: Error | null) => {
    if (!active) return;
    if (error) return;
    cleanup();
    // Defer by a microtask so Noble's _onConnect finishes updating peripheral.state
    // to 'connected' before we invoke peripheral.disconnect().
    Promise.resolve()
      .then(() => {
        if (nativeReleased || disposing) return undefined;
        if (connectedDevices.has(deviceId) || hasNewerActiveConnectAttempt(deviceId, attemptId)) {
          return undefined;
        }
        const resolvedPeripheral =
          peripheral ??
          discoveredDevices.get(deviceId) ??
          nobleInstance?._peripherals?.get(deviceId);
        return disconnectOrphanedNativeConnection(
          deviceId,
          resolvedPeripheral,
          'late-cancelled-connect',
          Boolean(resolvedPeripheral)
        );
      })
      .catch(() => undefined);
  };

  if (nobleInstance && typeof nobleInstance.on === 'function') {
    nobleInstance.on(connectEvent, onLateConnect);
  }
  if (peripheral && typeof peripheral.on === 'function') {
    peripheral.on('connect', onLateConnect);
  }
  lateConnectGuards.set(deviceId, { attemptId, cleanup });
}

function cancelNativeConnect(deviceId: string, peripheral?: Peripheral): void {
  if (nativeReleased) return;
  let peripheralCancelled = false;
  if (peripheral && typeof peripheral.cancelConnect === 'function') {
    try {
      // Real Noble Peripheral.cancelConnect() only delegates to _noble.cancelConnect
      // while peripheral.state === 'connecting'. Fall back to noble.cancelConnect(id)
      // if state diverged so OS-level cancellation is never skipped.
      const wasConnecting = peripheral.state === 'connecting';
      peripheral.cancelConnect();
      peripheralCancelled = wasConnecting || typeof noble?.cancelConnect !== 'function';
    } catch (error) {
      logger?.warn('[NobleBLE] Peripheral cancelConnect failed', {
        deviceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (!peripheralCancelled && typeof noble?.cancelConnect === 'function') {
    try {
      noble.cancelConnect(deviceId);
    } catch (error) {
      logger?.warn('[NobleBLE] Noble cancelConnect failed', {
        deviceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function disconnectNativeById(deviceId: string, reason: string): void {
  if (nativeReleased) return;
  if (typeof noble?.disconnect === 'function') {
    try {
      logger?.info('[NobleBLE] Disconnecting native BLE link by ID', { deviceId, reason });
      noble.disconnect(deviceId);
      return;
    } catch (error) {
      logger?.warn('[NobleBLE] Noble disconnect by ID failed', {
        deviceId,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (typeof noble?.cancelConnect === 'function') {
    try {
      logger?.info('[NobleBLE] Falling back to cancelConnect by ID for disconnect', {
        deviceId,
        reason,
      });
      noble.cancelConnect(deviceId);
    } catch (error) {
      logger?.warn('[NobleBLE] Noble cancelConnect fallback failed', {
        deviceId,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function trackNativeConnection(
  deviceId: string,
  kind: NativeConnectKind,
  operation: Promise<unknown>,
  cancelNative: (disconnectError?: Error) => void,
  peripheral?: Peripheral
): NativeConnectRequest {
  const attemptId = ++nextNativeConnectAttemptId;
  const request: NativeConnectRequest = {
    deviceId,
    attemptId,
    kind,
    peripheral,
    cancelled: false,
    settled: Promise.resolve(),
    cancel: (disconnectError?: Error) => {
      if (request.cancelled) return;
      request.cancelled = true;
      cancelNative(disconnectError);
    },
  };
  let deviceRequests = nativeConnectRequests.get(deviceId);
  if (!deviceRequests) {
    deviceRequests = new Map<number, NativeConnectRequest>();
    nativeConnectRequests.set(deviceId, deviceRequests);
  }
  deviceRequests.set(attemptId, request);
  request.settled = operation
    .then(
      () => undefined,
      () => undefined
    )
    .finally(() => {
      const current = nativeConnectRequests.get(deviceId);
      current?.delete(attemptId);
      if (current && current.size === 0) {
        nativeConnectRequests.delete(deviceId);
      }
    });
  return request;
}

function getAllNativeConnectRequests(): NativeConnectRequest[] {
  const all: NativeConnectRequest[] = [];
  for (const deviceRequests of nativeConnectRequests.values()) {
    for (const request of deviceRequests.values()) {
      all.push(request);
    }
  }
  return all;
}

function hasNativeConnectRequests(deviceId: string): boolean {
  const deviceRequests = nativeConnectRequests.get(deviceId);
  return Boolean(deviceRequests && deviceRequests.size > 0);
}

function hasUnsettledDirectNativeConnect(deviceId: string): boolean {
  const deviceRequests = nativeConnectRequests.get(deviceId);
  if (!deviceRequests) return false;
  for (const request of deviceRequests.values()) {
    if (request.kind === 'direct') return true;
  }
  return false;
}

function hasNewerActiveConnectAttempt(deviceId: string, attemptId: number): boolean {
  const deviceRequests = nativeConnectRequests.get(deviceId);
  if (!deviceRequests) return false;
  for (const request of deviceRequests.values()) {
    if (!request.cancelled && request.attemptId > attemptId) {
      return true;
    }
  }
  return false;
}

function hasActiveNativeConnectAttempt(deviceId: string): boolean {
  const deviceRequests = nativeConnectRequests.get(deviceId);
  if (!deviceRequests) return false;
  for (const request of deviceRequests.values()) {
    if (!request.cancelled) {
      return true;
    }
  }
  return false;
}

function cancelNativeConnectRequests(deviceId: string, disconnectError?: Error): void {
  const deviceRequests = nativeConnectRequests.get(deviceId);
  if (!deviceRequests) return;
  for (const request of Array.from(deviceRequests.values())) {
    try {
      request.cancel(disconnectError);
    } catch (error) {
      logger?.warn('[NobleBLE] Native connect cancellation failed', { deviceId, error });
    }
  }
}

function assertBleActive(): void {
  if (disposing) {
    throw ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected, 'Noble BLE is shutting down');
  }
}

type NobleBleNativeError = Error & {
  nativeErrorCode?: number;
  nativeErrorDomain?: string;
};

/**
 * CoreBluetooth error 14, "Peer removed pairing information", means the host
 * still holds a bond the device no longer has. It is the only structured
 * signal macOS gives us for a device that was reset; without it the App sees a
 * generic connection failure and never offers the re-pair guidance.
 *
 * Some Noble builds surface the domain and code as fields, others only keep
 * the domain in the message. Match the structured fields first and use the
 * narrow domain:code fallback only when no field is present.
 */
function isCoreBluetoothPeerRemovedPairingError(error: NobleBleNativeError): boolean {
  if (error.nativeErrorCode === 14 && error.nativeErrorDomain === 'CBErrorDomain') {
    return true;
  }
  return error.nativeErrorCode === undefined && /CBErrorDomain:\s*14\b/i.test(error.message);
}

export function createNobleBleConnectionError(error: NobleBleNativeError, messagePrefix = '') {
  const errorMessage = error.message;
  if (isCoreBluetoothPeerRemovedPairingError(error)) {
    return ERRORS.TypedError(
      HardwareErrorCode.BlePeerRemovedPairingInformation,
      HardwareErrorCodeMessage[HardwareErrorCode.BlePeerRemovedPairingInformation],
      {
        phase: 'connect',
        reason: 'peer_removed_pairing_information',
        nativeErrorMessage: `${messagePrefix}${errorMessage}`,
      }
    );
  }
  return ERRORS.TypedError(HardwareErrorCode.BleConnectedError, `${messagePrefix}${errorMessage}`);
}

export function createNobleBleIpcErrorResponse(error: unknown): NobleBleIpcErrorResponse {
  const candidate = error as {
    errorCode?: unknown;
    message?: unknown;
    name?: unknown;
    params?: unknown;
  };
  const errorCode =
    typeof candidate?.errorCode === 'number' ? candidate.errorCode : HardwareErrorCode.UnknownError;
  const message =
    typeof candidate?.message === 'string' ? candidate.message : String(error ?? 'Unknown error');
  const name = typeof candidate?.name === 'string' ? candidate.name : 'Error';
  let params: unknown;
  if (candidate?.params !== undefined) {
    try {
      const serializedParams = JSON.stringify(candidate.params);
      params = serializedParams === undefined ? undefined : JSON.parse(serializedParams);
    } catch {
      params = undefined;
    }
  }

  return {
    type: 'NobleBleIpcError',
    success: false,
    error: {
      name,
      message,
      errorCode,
      ...(params !== undefined ? { params } : {}),
    },
  };
}

// Bluetooth state management
const bluetoothState: {
  available: boolean;
  unsupported: boolean;
  initialized: boolean;
} = {
  available: false,
  unsupported: false,
  initialized: false,
};

// Global persistent state listener for app layer
let persistentStateListener: ((state: string) => void) | null = null;
let persistentDiscoverListener: ((peripheral: Peripheral) => void) | null = null;

// Device cache and connection state
const discoveredDevices = new Map<string, Peripheral>();
const connectedDevices = new Map<string, Peripheral>();
type PendingDeviceConnection = {
  peripheral: Peripheral;
  generation: number;
  cancel: (error: unknown) => void;
};
const connectingDevices = new Map<string, PendingDeviceConnection>();
let nextConnectionGeneration = 0;

function connectPeripheralWithCancellation(
  peripheral: Peripheral,
  deviceId: string,
  messagePrefix = ''
): Promise<void> {
  assertBleActive();
  return new Promise<void>((resolve, reject) => {
    const generation = ++nextConnectionGeneration;
    let settled = false;
    const settle = (settler: () => void): boolean => {
      if (settled) return false;
      settled = true;
      if (connectingDevices.get(deviceId)?.generation === generation) {
        connectingDevices.delete(deviceId);
      }
      settler();
      return true;
    };
    connectingDevices
      .get(deviceId)
      ?.cancel(
        ERRORS.TypedError(
          HardwareErrorCode.BleDeviceDisconnected,
          `Device ${deviceId} connect attempt was superseded`
        )
      );

    let completeNative!: () => void;
    clearLateConnectGuard(deviceId);
    const nativeRequest = trackNativeConnection(
      deviceId,
      'peripheral',
      new Promise<void>(resolveNative => {
        completeNative = resolveNative;
      }),
      () => {
        cancelNativeConnect(deviceId, peripheral);
        armLateConnectGuard(deviceId, nativeRequest.attemptId, peripheral);
      },
      peripheral
    );
    const pendingConnection: PendingDeviceConnection = {
      peripheral,
      generation,
      cancel: error => {
        settle(() => reject(error));
        nativeRequest.cancel();
      },
    };
    connectingDevices.set(deviceId, pendingConnection);

    const onConnect = (error?: Error | null) => {
      if (nativeReleased) {
        completeNative();
        return;
      }
      if (error) {
        settle(() => reject(createNobleBleConnectionError(error, messagePrefix)));
        completeNative();
        return;
      }

      if (
        !settle(() => {
          connectedDevices.set(deviceId, peripheral);
          resolve();
        })
      ) {
        const activeConnection = connectingDevices.get(deviceId);
        const activeConnected = connectedDevices.get(deviceId);
        const ownedByNewerAttempt =
          (activeConnection && activeConnection.peripheral === peripheral) ||
          activeConnected === peripheral ||
          hasNewerActiveConnectAttempt(deviceId, nativeRequest.attemptId);
        if (!ownedByNewerAttempt) {
          disconnectOrphanedNativeConnection(deviceId, peripheral, 'late-peripheral-connect', true)
            .catch(() => undefined)
            .finally(completeNative);
          return;
        }
      }
      completeNative();
    };
    try {
      peripheral.connect(onConnect);
    } catch (error) {
      completeNative();
      settle(() => reject(error));
    }
  });
}
const pairedDevices = new Set<string>(); // Windows BLE device pairing status tracking
/**
 * Devices that completed at least one encrypted link in this process. Unlike
 * pairedDevices this survives an ordinary teardown: after a device wipe the
 * host still holds the old bond, so the next pairing failure is the stale-bond
 * case rather than a first-time pairing attempt.
 */
const bondedDevices = new Set<string>();
/**
 * Devices whose onboarding pairing the user explicitly cancelled. Kept until
 * the next connect so an in-flight Windows write loop can report cancellation
 * instead of a generic disconnect.
 */
const pairingCanceledDevices = new Set<string>();
// A direct connect that timed out or errored is skipped briefly; a pairing
// cancel must clear it or the retry loses its fast path for no reason.
const directConnectCooldownUntil = new Map<string, number>();
const deviceCharacteristics = new Map<string, CharacteristicPair>();
const notificationCallbacks = new Map<string, (data: string) => void>();
const subscribedDevices = new Map<string, boolean>(); // Track subscription status

// 🔒 Subscription operation state tracking to prevent race conditions
const subscriptionOperations = new Map<string, 'subscribing' | 'unsubscribing' | 'idle'>();
const deviceDisconnectListeners = new Map<
  string,
  { peripheral: Peripheral; listener: () => void }
>();
const deviceMtuListeners = new Map<
  string,
  { peripheral: Peripheral; listener: (mtu: number) => void }
>();

// Windows-only response watchdog state moved to utils/windows-ble-recovery

// Pairing-related state removed

// Device operation history removed

// Service UUIDs to scan for - using constants from hd-shared
const ONEKEY_SERVICE_UUIDS = [ONEKEY_SERVICE_UUID];
const ONEKEY_SERVICE_UUID_ALIASES = createKnownBleUuidAliases(ONEKEY_SERVICE_UUID);
const ONEKEY_WRITE_UUID_ALIASES = createKnownBleUuidAliases(ONEKEY_WRITE_CHARACTERISTIC_UUID);
const ONEKEY_NOTIFY_UUID_ALIASES = createKnownBleUuidAliases(ONEKEY_NOTIFY_CHARACTERISTIC_UUID);

// Timeout and interval constants
const BLUETOOTH_INIT_TIMEOUT = 10000; // 10 seconds for Bluetooth initialization
const DEVICE_SCAN_TIMEOUT = 5000; // 5 seconds for device scanning
const DEVICE_CHECK_INTERVAL = 500; // 500ms interval for periodic device checks
const SERVICE_DISCOVERY_TIMEOUT = 10000; // 10 seconds for service discovery
const BLE_CLEANUP_TIMEOUT = 250;
// A physical teardown must actually reach the OS before the device can return
// to a clean state; 250ms routinely declared success while CoreBluetooth was
// still disconnecting, leaving no trace when the teardown never completed.
export const BLE_DISCONNECT_CONFIRM_TIMEOUT_MS = 3000;
export const BLE_DISCONNECT_RETRY_MAX_ATTEMPTS = 3;
export const BLE_DISCONNECT_RETRY_BASE_DELAY_MS = 1000;
// Renderer release is logical only; this timer physically frees the device.
// Keep it SHORT: the Classic 1S goes protocol-deaf when a link is dropped
// after sitting idle for minutes (field logs 2026-08-19: every deaf window
// followed a 3-minute-idle disconnect, while disconnects right after traffic
// have never produced one across 6.5.0's per-call teardown history). A hot
// disconnect ~20s after the last operation stays inside the proven-safe
// pattern and also shrinks the window in which phones cannot see the device.
export const BLE_IDLE_DISCONNECT_MS = 20_000;
// Ceiling while a call is in flight: no outstanding write, but not forever.
export const BLE_BUSY_BACKSTOP_MS = 10 * 60_000;
// Absolute ceiling for a single physical BLE connection so repeated timer resets
// cannot keep the device occupied indefinitely.
export const BLE_BUSY_BACKSTOP_MAX_MS = 30 * 60_000;

// Write-related constants
const BLE_PACKET_SIZE_FALLBACK = 192;
const BLE_PACKET_SIZE_MAXIMUM = 244;
const DEFAULT_WRITE_PACING_DELAY_MS = 5;
const RETRY_CONFIG = { MAX_ATTEMPTS: 15, WRITE_TIMEOUT: 2000 } as const;
const IS_WINDOWS = process.platform === 'win32';
/**
 * Pairing-specific WinRT / GATT authentication failures that always indicate a
 * pairing failure regardless of connection state.
 */
const WINDOWS_PAIRING_FAILURE_PATTERNS = [
  /access\s+denied/i,
  /protocol\s+error/i,
  /insufficient\s+authentication/i,
  /insufficient\s+encryption/i,
  /gatt_insuf/i,
];
/**
 * WinRT reports both a cancelled system pairing prompt and a stale host bond as
 * `AsyncStatus::Error` ("status: 3"), which is also used for generic GATT errors
 * after pairing. Only treat a bare `status: 3` as a pairing failure while in
 * pairing context (before the device is paired).
 */
const WINDOWS_ASYNC_STATUS_ERROR_PATTERN = /status:\s*3\b/i;

export function resolveNobleBleWritePacingDelay(options?: NobleBleWriteOptions) {
  return typeof options?.pacingDelayMs === 'number' && Number.isFinite(options.pacingDelayMs)
    ? Math.min(Math.max(Math.floor(options.pacingDelayMs), 0), 1000)
    : DEFAULT_WRITE_PACING_DELAY_MS;
}

function nativeBleErrorText(error: unknown): string {
  if (!error || typeof error !== 'object') {
    return typeof error === 'string' ? error : '';
  }
  const candidate = error as { message?: unknown; reason?: unknown };
  return [candidate.reason, candidate.message]
    .filter((value): value is string => typeof value === 'string')
    .join(' ');
}

export function isWindowsPairingFailureText(text: string): boolean {
  return WINDOWS_PAIRING_FAILURE_PATTERNS.some(pattern => pattern.test(text));
}

export function isWindowsPairingFailureInContext(text: string, pairingContext: boolean): boolean {
  return (
    isWindowsPairingFailureText(text) ||
    (pairingContext && WINDOWS_ASYNC_STATUS_ERROR_PATTERN.test(text))
  );
}

function isWindowsPairingFailure(error: unknown, options: { pairingContext: boolean }): boolean {
  return (
    IS_WINDOWS &&
    isWindowsPairingFailureInContext(nativeBleErrorText(error), options.pairingContext)
  );
}

/**
 * A cancelled system prompt is a user abort: retryable, and no re-pair dialog.
 * A pairing failure on a device this process had already paired with is the
 * stale host bond left behind by a device wipe. Any other authentication
 * failure is a pairing failure the user can retry.
 */
export function resolveWindowsPairingErrorCode(options: {
  wasBonded: boolean;
  canceled: boolean;
}): (typeof HardwareErrorCode)[keyof typeof HardwareErrorCode] {
  if (options.canceled) return HardwareErrorCode.BleDeviceBondedCanceled;
  if (options.wasBonded) return HardwareErrorCode.BleBondInvalid;
  return HardwareErrorCode.BleDeviceBondError;
}

function createWindowsPairingError(
  deviceId: string,
  error: unknown,
  stage: 'subscribe' | 'write'
): ReturnType<typeof ERRORS.TypedError> {
  const canceled = pairingCanceledDevices.has(deviceId);
  const wasBonded = bondedDevices.has(deviceId);
  const code = resolveWindowsPairingErrorCode({ wasBonded, canceled });
  const nativeErrorMessage = nativeBleErrorText(error).slice(0, 240);
  let reason = 'pairing_failed';
  if (canceled) reason = 'canceled';
  else if (wasBonded) reason = 'stale_bond';
  return ERRORS.TypedError(code, HardwareErrorCodeMessage[code], {
    phase: 'pairing',
    platform: 'win32',
    stage,
    reason,
    ...(nativeErrorMessage ? { nativeErrorMessage } : {}),
  });
}

/**
 * A pairing that never produced a notification is a failure, not a silent
 * success: the Windows write returns before the OS has finished pairing and
 * WinRT can report success for a write the device rejected. A device that was
 * bonded before is the stale-bond case; otherwise pairing simply failed.
 */
export function resolveWindowsNoResponseErrorCode(
  wasBonded: boolean
): (typeof HardwareErrorCode)[keyof typeof HardwareErrorCode] {
  return wasBonded ? HardwareErrorCode.BleBondInvalid : HardwareErrorCode.BleDeviceBondError;
}

function createWindowsPairingNoResponseError(
  deviceId: string
): ReturnType<typeof ERRORS.TypedError> {
  const wasBonded = bondedDevices.has(deviceId);
  const code = resolveWindowsNoResponseErrorCode(wasBonded);
  return ERRORS.TypedError(code, HardwareErrorCodeMessage[code], {
    phase: 'pairing',
    platform: 'win32',
    stage: 'write',
    reason: wasBonded ? 'stale_bond' : 'pairing_no_response',
  });
}

function isOneKeyPeripheral(peripheral: Peripheral) {
  const serviceUuids = peripheral.advertisement?.serviceUuids;
  const localName = peripheral.advertisement?.localName;

  if (!localName?.trim()) {
    return false;
  }

  return (
    hasOnekeyCommunicationService(serviceUuids) &&
    isOnekeyBluetoothDevice({
      id: peripheral.id,
      localName,
      serviceUuids,
    })
  );
}

/**
 * Forward a single BLE notification chunk (not an assembled packet) to the
 * renderer-side transport. Packet reassembly is handled by ElectronBleTransport.
 */
function emitRawNotification(deviceId: string, data: Buffer): void {
  const appCb = notificationCallbacks.get(deviceId);
  if (appCb) appCb(data.toString('hex'));
}

// Check Bluetooth availability - returns detailed state
async function checkBluetoothAvailability(): Promise<{
  available: boolean;
  state: string;
  unsupported: boolean;
  initialized: boolean;
}> {
  // Use existing initializeNoble which already handles bluetooth state
  if (!bluetoothState.initialized) {
    await initializeNoble();
  }

  const currentState = noble?.state || 'unknown';

  return {
    available: bluetoothState.available,
    state: currentState,
    unsupported: bluetoothState.unsupported,
    initialized: bluetoothState.initialized,
  };
}

// Setup persistent state listener for app layer
function setupPersistentStateListener(): void {
  if (!noble || persistentStateListener) return;

  persistentStateListener = (state: string) => {
    logger?.info('[NobleBLE] Persistent state change:', state);

    // Update global state
    updateBluetoothState(state);

    // When Bluetooth is powered off, clear all device caches and reset state to avoid stale peripherals
    if (state === 'poweredOff') {
      logger?.info('[NobleBLE] Bluetooth powered off - clearing device caches and resetting state');

      // Cleanup all connected devices (send disconnect event to renderer)
      const connectedIds = Array.from(connectedDevices.keys());
      for (const deviceId of connectedIds) {
        try {
          cleanupDevice(deviceId, undefined, {
            cleanupConnection: true,
            sendDisconnectEvent: true,
            cancelOperations: true,
            reason: 'bluetooth-poweredOff',
          });
        } catch (e) {
          safeLog(logger, 'error', 'Failed to cleanup device during poweredOff', {
            deviceId,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }

      // Clear discovery and subscription-related states to ensure next connect starts from state-1
      clearAllLateConnectGuards();
      for (const id of Array.from(pendingDisconnectCleanups.keys())) {
        clearPendingDisconnectCleanup(id);
      }
      busyBackstopDeadlines.clear();
      discoveredDevices.clear();
      deviceCharacteristics.clear();
      subscribedDevices.clear();
      notificationCallbacks.clear();
      subscriptionOperations.clear();
      pairedDevices.clear();
      // The adapter was reset, so no host bond evidence survives either.
      bondedDevices.clear();
      pairingCanceledDevices.clear();
      directConnectCooldownUntil.clear();

      // Best-effort stop scanning
      if (noble) {
        try {
          noble.stopScanning();
        } catch (e) {
          safeLog(
            logger,
            'error',
            'Failed to stop scanning on poweredOff',
            e instanceof Error ? e.message : String(e)
          );
        }
      }
    }
  };

  noble.on('stateChange', persistentStateListener);
  logger?.info('[NobleBLE] Persistent state listener setup');

  // Manually check and update initial state
  const currentState = noble.state;
  if (currentState) {
    logger?.info('[NobleBLE] Initial state detected:', currentState);
    updateBluetoothState(currentState);
  }
}

// Update bluetooth state helper
function updateBluetoothState(state: string): void {
  if (state === 'poweredOn') {
    bluetoothState.available = true;
    bluetoothState.unsupported = false;
    bluetoothState.initialized = true;
  } else if (state === 'unsupported') {
    bluetoothState.available = false;
    bluetoothState.unsupported = true;
    bluetoothState.initialized = true;
  } else if (state === 'poweredOff') {
    bluetoothState.available = false;
    bluetoothState.unsupported = false;
    bluetoothState.initialized = true;
  } else if (state === 'unauthorized') {
    bluetoothState.available = false;
    bluetoothState.unsupported = false;
    bluetoothState.initialized = true;
  }
}

// Initialize Noble
async function initializeNoble(): Promise<void> {
  assertBleActive();
  if (noble) {
    if (noble.state === 'poweredOff') {
      throw ERRORS.TypedError(HardwareErrorCode.BlePoweredOff);
    }
    if (noble.state === 'unsupported') {
      throw ERRORS.TypedError(HardwareErrorCode.BleUnsupported);
    }
    if (noble.state === 'unauthorized') {
      throw ERRORS.TypedError(HardwareErrorCode.BleLocationError);
    }
    return;
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    noble = require('@stoprocent/noble') as NobleModule;
    logger?.info('[NobleBLE] Noble library loaded');

    // Register the process-lifetime state listener before any early return:
    // the poweredOn fast path below would otherwise skip it for the whole
    // session, leaving poweredOff cache/state reconciliation dead.
    setupPersistentStateListener();

    // Wait for Bluetooth to be ready
    await new Promise<void>((resolve, reject) => {
      if (!noble) {
        reject(ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'Noble not initialized'));
        return;
      }

      if (noble.state === 'poweredOn') {
        resolve();
        return;
      }

      const timeout = setTimeout(() => {
        cleanup();
        reject(
          ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'Bluetooth initialization timeout')
        );
      }, BLUETOOTH_INIT_TIMEOUT);

      const cleanup = () => {
        pendingCancellations.delete(cancel);
        clearTimeout(timeout);
        if (noble) {
          noble.removeListener('stateChange', onStateChange);
        }
      };

      const onStateChange = (state: string) => {
        logger?.info('[NobleBLE] Bluetooth state:', state);

        if (state === 'poweredOn') {
          cleanup();
          resolve();
        } else if (state === 'unsupported') {
          cleanup();
          reject(ERRORS.TypedError(HardwareErrorCode.BleUnsupported));
        } else if (state === 'poweredOff') {
          cleanup();
          reject(ERRORS.TypedError(HardwareErrorCode.BlePoweredOff));
        } else if (state === 'unauthorized') {
          cleanup();
          reject(ERRORS.TypedError(HardwareErrorCode.BleLocationError));
        }
      };

      const cancel = () => {
        cleanup();
        reject(
          ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected, 'Noble BLE is shutting down')
        );
      };
      pendingCancellations.add(cancel);
      noble.on('stateChange', onStateChange);
      onStateChange(noble.state);
    });

    assertBleActive();
    // Set up device discovery
    if (!persistentDiscoverListener) {
      persistentDiscoverListener = (peripheral: Peripheral) => {
        handleDeviceDiscovered(peripheral);
      };
      noble.on('discover', persistentDiscoverListener);
    }

    logger?.info('[NobleBLE] Noble initialized successfully');
  } catch (error) {
    logger?.error('[NobleBLE] Failed to initialize Noble:', error);
    bluetoothState.unsupported = noble?.state === 'unsupported';
    bluetoothState.initialized = true;
    throw error;
  }
}

// (Removed) cancelPairing: pairing is handled automatically during Windows init now

// ===== Unified Device Cleanup System =====

/**
 * Device cleanup options
 */
interface DeviceCleanupOptions {
  /** Whether to clean up BLE connection state */
  cleanupConnection?: boolean;
  /** Whether to clean up discovered cache (discoveredDevices Map) */
  cleanupDiscoveredCache?: boolean;
  /** Whether to send disconnect event */
  sendDisconnectEvent?: boolean;
  /**
   * Why the link went down, forwarded to renderers on BLE_DEVICE_DISCONNECTED.
   * Defaults to a real peripheral drop; the keep-alive path overrides it so
   * consumers can tell an internal idle release from a device that left.
   */
  disconnectReason?: EBleDisconnectReason;
  /** Whether to cancel ongoing operations */
  cancelOperations?: boolean;
  /** Cleanup reason (for logging) */
  reason?: string;
}

// One timer per device, in the main process so a reload cannot orphan a link.
const idleDisconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();

// Absolute busy-backstop deadline per active physical link, cleared only on physical teardown.
const busyBackstopDeadlines = new Map<string, number>();

// A fired timer cannot be cancelled; connect awaits its disconnect or the fast
// path hands back a link torn down a moment later (BleTimeoutError 713).
const idleDisconnectInFlight = new Map<string, Promise<void>>();

type PendingDisconnectCleanup = {
  deviceId: string;
  peripheral?: Peripheral;
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
  inFlight?: Promise<void>;
  onDisconnect?: () => void;
};

const pendingDisconnectCleanups = new Map<string, PendingDisconnectCleanup>();
const orphanDisconnectInFlight = new Map<string, Promise<void>>();

async function awaitOrphanDisconnect(deviceId: string): Promise<void> {
  const pending = orphanDisconnectInFlight.get(deviceId);
  if (pending) await pending.catch(() => undefined);
}

function clearPendingDisconnectCleanup(deviceId: string): void {
  const entry = pendingDisconnectCleanups.get(deviceId);
  if (!entry) return;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }
  if (entry.peripheral && entry.onDisconnect) {
    entry.peripheral.removeListener('disconnect', entry.onDisconnect);
    entry.onDisconnect = undefined;
  }
  pendingDisconnectCleanups.delete(deviceId);
}

async function settlePendingDisconnectCleanupForConnect(deviceId: string): Promise<void> {
  const entry = pendingDisconnectCleanups.get(deviceId);
  if (!entry) return;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }
  const { inFlight } = entry;
  clearPendingDisconnectCleanup(deviceId);
  if (inFlight) {
    await inFlight.catch(() => undefined);
  }
}

async function disconnectPeripheralWithConfirmation(
  deviceId: string,
  peripheral: Peripheral
): Promise<boolean> {
  if (nativeReleased) return true;
  let confirmed = false;
  try {
    await runBleCallbackOperation(
      callback => {
        peripheral.disconnect(() => {
          confirmed = true;
          callback();
        });
      },
      {
        timeoutMs: BLE_DISCONNECT_CONFIRM_TIMEOUT_MS,
        timeoutBehavior: 'resolve',
      }
    );
  } catch (error) {
    logger?.warn('[NobleBLE] Peripheral disconnect threw', {
      deviceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return confirmed || peripheral.state === 'disconnected';
}

function scheduleNextPendingDisconnectRetry(entry: PendingDisconnectCleanup): void {
  if (disposing || nativeReleased) {
    clearPendingDisconnectCleanup(entry.deviceId);
    return;
  }
  if (entry.attempts >= BLE_DISCONNECT_RETRY_MAX_ATTEMPTS) {
    logger?.warn('[NobleBLE] Physical disconnect remained unconfirmed after max retries', {
      deviceId: entry.deviceId,
      attempts: entry.attempts,
      peripheralState: entry.peripheral?.state,
    });
    clearPendingDisconnectCleanup(entry.deviceId);
    return;
  }
  const delayMs = BLE_DISCONNECT_RETRY_BASE_DELAY_MS * 2 ** entry.attempts;
  entry.timer = setTimeout(() => {
    entry.timer = undefined;
    if (pendingDisconnectCleanups.get(entry.deviceId) !== entry) return;
    if (disposing || nativeReleased) {
      clearPendingDisconnectCleanup(entry.deviceId);
      return;
    }
    if (
      connectedDevices.has(entry.deviceId) ||
      connectingDevices.has(entry.deviceId) ||
      hasNativeConnectRequests(entry.deviceId)
    ) {
      clearPendingDisconnectCleanup(entry.deviceId);
      return;
    }

    entry.attempts += 1;
    const { deviceId, peripheral } = entry;
    logger?.info('[NobleBLE] Retrying unconfirmed physical disconnect', {
      deviceId,
      attempt: entry.attempts,
      maxAttempts: BLE_DISCONNECT_RETRY_MAX_ATTEMPTS,
      peripheralState: peripheral?.state,
    });

    const retryPromise = (async () => {
      if (peripheral) {
        if (peripheral.state === 'disconnected') {
          clearPendingDisconnectCleanup(deviceId);
          return;
        }
        const confirmed = await disconnectPeripheralWithConfirmation(deviceId, peripheral);
        if (confirmed) {
          logger?.info('[NobleBLE] Pending physical disconnect confirmed on retry', {
            deviceId,
            attempt: entry.attempts,
          });
          if (pendingDisconnectCleanups.get(deviceId) === entry) {
            clearPendingDisconnectCleanup(deviceId);
          }
          return;
        }
      }
      // The confirmation wait can outlive this entry: a new link may own the ID now.
      if (pendingDisconnectCleanups.get(deviceId) !== entry) return;
      if (
        connectedDevices.has(deviceId) ||
        connectingDevices.has(deviceId) ||
        hasNativeConnectRequests(deviceId)
      ) {
        clearPendingDisconnectCleanup(deviceId);
        return;
      }
      disconnectNativeById(deviceId, `pending-disconnect-retry-${entry.attempts}`);
      if (pendingDisconnectCleanups.get(deviceId) === entry) {
        scheduleNextPendingDisconnectRetry(entry);
      }
    })()
      .catch(error => {
        logger?.warn('[NobleBLE] Pending disconnect retry failed', {
          deviceId,
          attempt: entry.attempts,
          error: error instanceof Error ? error.message : String(error),
        });
        if (pendingDisconnectCleanups.get(deviceId) === entry) {
          scheduleNextPendingDisconnectRetry(entry);
        }
      })
      .finally(() => {
        if (entry.inFlight === retryPromise) {
          entry.inFlight = undefined;
        }
      });
    entry.inFlight = retryPromise;
  }, delayMs);
}

function schedulePendingDisconnectCleanup(deviceId: string, peripheral?: Peripheral): void {
  if (disposing || nativeReleased) return;
  if (peripheral?.state === 'disconnected') {
    clearPendingDisconnectCleanup(deviceId);
    return;
  }
  clearPendingDisconnectCleanup(deviceId);
  const entry: PendingDisconnectCleanup = {
    deviceId,
    peripheral,
    attempts: 0,
  };
  if (peripheral) {
    const onDisconnect = () => {
      if (pendingDisconnectCleanups.get(deviceId) === entry) {
        logger?.info('[NobleBLE] Pending physical disconnect confirmed asynchronously', {
          deviceId,
        });
        clearPendingDisconnectCleanup(deviceId);
      }
    };
    entry.onDisconnect = onDisconnect;
    peripheral.once('disconnect', onDisconnect);
  }
  pendingDisconnectCleanups.set(deviceId, entry);
  scheduleNextPendingDisconnectRetry(entry);
}

function disconnectOrphanedNativeConnection(
  deviceId: string,
  peripheral: Peripheral | undefined,
  reason: string,
  forcePeripheralDisconnect = false
): Promise<void> {
  if (nativeReleased) return Promise.resolve();

  const previous = orphanDisconnectInFlight.get(deviceId);
  const isActivelyOwned = () =>
    connectedDevices.has(deviceId) ||
    connectingDevices.has(deviceId) ||
    hasActiveNativeConnectAttempt(deviceId);

  // Register the teardown in per-device tracking before issuing any native
  // disconnect so a new acquire waits for all teardown calls to finish first.
  const teardown = (previous ? previous.catch(() => undefined) : Promise.resolve())
    .then(async () => {
      if (nativeReleased || isActivelyOwned()) return;
      if (peripheral && (forcePeripheralDisconnect || peripheral.state === 'connected')) {
        try {
          peripheral.removeAllListeners('disconnect');
          const confirmed = await disconnectPeripheralWithConfirmation(deviceId, peripheral);
          if (nativeReleased || isActivelyOwned()) return;
          if (!confirmed) {
            logger?.warn('[NobleBLE] Late physical disconnect did not confirm in time', {
              deviceId,
              reason,
              peripheralState: peripheral.state,
            });
            disconnectNativeById(deviceId, `${reason}-unconfirmed`);
            schedulePendingDisconnectCleanup(deviceId, peripheral);
          }
          return;
        } catch {
          if (nativeReleased || isActivelyOwned()) return;
          // Fall through to ID-based native disconnect.
        }
      }
      disconnectNativeById(deviceId, reason);
    })
    .finally(() => {
      if (orphanDisconnectInFlight.get(deviceId) === teardown) {
        orphanDisconnectInFlight.delete(deviceId);
      }
    });

  orphanDisconnectInFlight.set(deviceId, teardown);
  return teardown;
}

function clearIdleDisconnect(deviceId: string): void {
  const timer = idleDisconnectTimers.get(deviceId);
  if (timer) {
    clearTimeout(timer);
    idleDisconnectTimers.delete(deviceId);
  }
}

/** Settle any keep-alive disconnect already running for this device. */
async function awaitIdleDisconnect(deviceId: string): Promise<void> {
  const pending = idleDisconnectInFlight.get(deviceId);
  if (pending) await pending.catch(() => undefined);
}

function broadcastToAllWebContents(channel: string, payload: unknown): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const { webContents: electronWebContents } = require('electron') as {
      webContents: { getAllWebContents(): WebContents[] };
    };
    for (const wc of electronWebContents.getAllWebContents()) {
      if (!wc.isDestroyed()) wc.send(channel, payload);
    }
  } catch (error) {
    logger?.error('[NobleBLE] broadcast failed:', { channel, error: String(error) });
  }
}

function armIdleDisconnect(
  deviceId: string,
  ms: number = BLE_IDLE_DISCONNECT_MS,
  reason: 'idle' | 'busy-backstop' = 'idle'
): void {
  clearIdleDisconnect(deviceId);
  if (disposing) return;
  const now = Date.now();
  let effectiveMs = ms;
  let effectiveReason: 'idle' | 'busy-backstop' | 'busy-backstop-max' = reason;
  if (reason === 'busy-backstop') {
    let deadline = busyBackstopDeadlines.get(deviceId);
    if (deadline === undefined) {
      deadline = now + BLE_BUSY_BACKSTOP_MAX_MS;
      busyBackstopDeadlines.set(deviceId, deadline);
    }
    const remainingMs = Math.max(0, deadline - now);
    if (remainingMs <= ms) {
      effectiveMs = remainingMs;
      effectiveReason = 'busy-backstop-max';
    }
  } else {
    const deadline = busyBackstopDeadlines.get(deviceId);
    if (deadline !== undefined) {
      const remainingMs = Math.max(0, deadline - now);
      if (remainingMs < effectiveMs) {
        effectiveMs = remainingMs;
        effectiveReason = 'busy-backstop-max';
      }
    }
  }
  idleDisconnectTimers.set(
    deviceId,
    setTimeout(() => {
      idleDisconnectTimers.delete(deviceId);
      if (!connectedDevices.has(deviceId)) return;
      logger?.info('[NobleBLE] Keep-alive timeout, disconnecting device', {
        deviceId,
        reason: effectiveReason,
      });
      const peripheral = connectedDevices.get(deviceId);
      const deviceName = peripheral?.advertisement?.localName || 'Unknown Device';
      // Unsubscribe CCCD before dropping the link, matching every other
      // teardown path: the 1S leaves its notify session half-open when the
      // link drops without an unsubscribe and then ignores application
      // protocol traffic on NEW links for tens of minutes (field log
      // 2026-08-19: the lone unsubscribe-skipping idle teardown caused a
      // 6-attempt reconnect loop; unsubscribe-first teardowns reconnected
      // instantly).
      const pending = unsubscribeNotifications(deviceId)
        .catch(error => {
          logger?.warn('[NobleBLE] Keep-alive unsubscribe failed, disconnecting anyway', {
            deviceId,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .then(() => disconnectDevice(deviceId))
        .then(() => {
          // A call is still in flight here; it must reject, not hang.
          // Both 'idle' and 'busy-backstop' report IdleKeepAlive on purpose:
          // we reclaimed the link ourselves and have no evidence the device
          // left, so consumers must not mark it disconnected. The in-flight
          // call still fails, via the renderer dropping its device state.
          broadcastToAllWebContents(EOneKeyBleMessageKeys.BLE_DEVICE_DISCONNECTED, {
            id: deviceId,
            name: deviceName,
            reason: EBleDisconnectReason.IdleKeepAlive,
          });
        })
        .catch(error => {
          logger?.error('[NobleBLE] Keep-alive disconnect failed', { deviceId, error });
        })
        .finally(() => {
          if (idleDisconnectInFlight.get(deviceId) === pending) {
            idleDisconnectInFlight.delete(deviceId);
          }
        });
      idleDisconnectInFlight.set(deviceId, pending);
    }, effectiveMs)
  );
}

/**
 * Unified device cleanup function - single entry point for all cleanup operations
 */
function cleanupDevice(
  deviceId: string,
  _webContents?: WebContents,
  options: DeviceCleanupOptions = {}
): void {
  const {
    cleanupConnection = true,
    cleanupDiscoveredCache = false,
    sendDisconnectEvent = false,
    cancelOperations = true,
    reason = 'unknown',
    disconnectReason = EBleDisconnectReason.DeviceDisconnected,
  } = options;

  logger?.info('[NobleBLE] Starting device cleanup', {
    deviceId,
    reason,
    cleanupConnection,
    cleanupDiscoveredCache,
    sendDisconnectEvent,
    cancelOperations,
  });

  clearIdleDisconnect(deviceId);
  directConnectCooldownUntil.delete(deviceId);

  // Get device info before cleanup
  const peripheral = connectedDevices.get(deviceId);
  const deviceName = peripheral?.advertisement?.localName || 'Unknown Device';

  // 1. Clean up connection state
  if (cleanupConnection) {
    busyBackstopDeadlines.delete(deviceId);
    clearPendingDisconnectCleanup(deviceId);
    const cancelError = ERRORS.TypedError(
      HardwareErrorCode.BleDeviceDisconnected,
      `Device ${deviceId} disconnected while connecting`
    );
    // Settle pending peripheral connection before native cancel so synchronous
    // Noble cancelConnect callbacks cannot overwrite BleDeviceDisconnected.
    connectingDevices.get(deviceId)?.cancel(cancelError);
    cancelNativeConnectRequests(deviceId, cancelError);
    const disconnectEntry = deviceDisconnectListeners.get(deviceId);
    if (disconnectEntry) {
      disconnectEntry.peripheral.removeListener('disconnect', disconnectEntry.listener);
      deviceDisconnectListeners.delete(deviceId);
    }
    const mtuEntry = deviceMtuListeners.get(deviceId);
    if (mtuEntry) {
      mtuEntry.peripheral.removeListener('mtu', mtuEntry.listener);
      deviceMtuListeners.delete(deviceId);
    }
    connectedDevices.delete(deviceId);
    deviceCharacteristics.delete(deviceId);
    notificationCallbacks.delete(deviceId);
    subscribedDevices.delete(deviceId);
    subscriptionOperations.delete(deviceId);
    pairedDevices.delete(deviceId);
  }

  // 2. Clean up discovered cache (optional)
  if (cleanupDiscoveredCache) {
    discoveredDevices.delete(deviceId);
  }

  // 3. Send disconnect event (if needed). Broadcast, not the captured
  // webContents: a kept-alive link outlives a renderer soft restart, and the
  // new renderer still needs to hear the device dropped (same as the idle path).
  if (sendDisconnectEvent) {
    broadcastToAllWebContents(EOneKeyBleMessageKeys.BLE_DEVICE_DISCONNECTED, {
      id: deviceId,
      name: deviceName,
      reason: disconnectReason,
    });
  }

  logger?.info('[NobleBLE] Device cleanup completed', { deviceId, reason });
}

/**
 * Handle device disconnect - automatic disconnect case
 */
function handleDeviceDisconnect(deviceId: string, webContents: WebContents): void {
  logger?.error('[NobleBLE] ⚠️  DEVICE DISCONNECT DETECTED:', {
    deviceId,
    hasPeripheral: connectedDevices.has(deviceId),
    hasCharacteristics: deviceCharacteristics.has(deviceId),
    stackTrace: new Error().stack?.split('\n').slice(1, 5),
  });

  cleanupDevice(deviceId, webContents, {
    cleanupConnection: true,
    // Same stale-object hazard as manual disconnect: an externally dropped
    // link invalidates the cached peripheral for the next reconnect.
    cleanupDiscoveredCache: true,
    sendDisconnectEvent: true,
    cancelOperations: true,
    reason: 'auto-disconnect',
  });
}

// Set up disconnect listener for a peripheral
function setupDisconnectListener(
  peripheral: Peripheral,
  deviceId: string,
  webContents: WebContents
): void {
  const existing = deviceDisconnectListeners.get(deviceId);
  if (existing) {
    existing.peripheral.removeListener('disconnect', existing.listener);
  }

  const listener = () => {
    handleDeviceDisconnect(deviceId, webContents);
  };
  deviceDisconnectListeners.set(deviceId, { peripheral, listener });
  peripheral.on('disconnect', listener);
  setupMtuListener(peripheral, deviceId, webContents);
}

function setupMtuListener(
  peripheral: Peripheral,
  deviceId: string,
  webContents: WebContents
): void {
  const existing = deviceMtuListeners.get(deviceId);
  if (existing) {
    existing.peripheral.removeListener('mtu', existing.listener);
  }

  const listener = (mtu: number) => {
    const normalizedMtu = resolveNobleAttMtu(mtu);
    if (normalizedMtu === undefined) return;
    // A kept-alive link can outlive the renderer this closure captured.
    if (webContents.isDestroyed()) return;
    webContents.send(EOneKeyBleMessageKeys.NOBLE_BLE_MTU_CHANGED, {
      id: deviceId,
      mtu: normalizedMtu,
    });
  };
  deviceMtuListeners.set(deviceId, { peripheral, listener });
  peripheral.on('mtu', listener);
}

// ===== Write helpers (inline) =====

async function writeCharacteristicWithoutResponse(
  deviceId: string,
  writeCharacteristic: Characteristic,
  buffer: Buffer
): Promise<void> {
  assertBleActive();
  return new Promise((resolve, reject) => {
    writeCharacteristic.write(buffer, true, (error?: Error) => {
      if (error) {
        logger?.error('[NobleBLE] Write failed', { deviceId, error: String(error) });
        reject(error);
        return;
      }
      resolve();
    });
  });
}

/**
 * Return every Windows pairing transient to its initial state so the next
 * acquire opens a fresh link and can trigger the system pairing flow again.
 * Deliberately keeps bondedDevices: that is what identifies a stale host bond
 * on the attempt that follows a device wipe.
 */
async function abortWindowsPairing(deviceId: string): Promise<void> {
  await unsubscribeNotifications(deviceId).catch(() => undefined);
  await disconnectDevice(deviceId).catch(() => undefined);
  discoveredDevices.delete(deviceId);
  deviceCharacteristics.delete(deviceId);
  notificationCallbacks.delete(deviceId);
  subscribedDevices.delete(deviceId);
  subscriptionOperations.set(deviceId, 'idle');
  pairedDevices.delete(deviceId);
  directConnectCooldownUntil.delete(deviceId);
}

async function attemptWindowsWriteUntilPaired(
  deviceId: string,
  doGetWriteCharacteristic: () => Characteristic | null | undefined,
  payload: Buffer,
  contextLabel: string
): Promise<void> {
  const timeoutMs = RETRY_CONFIG.WRITE_TIMEOUT;
  for (let attempt = 1; attempt <= RETRY_CONFIG.MAX_ATTEMPTS; attempt++) {
    // The user cancelled while a write or the inter-attempt wait was running.
    // This is an abort, not a link loss: Core must not retry it automatically.
    if (pairingCanceledDevices.has(deviceId)) {
      throw createPairingCanceledError();
    }
    // If disconnected, abort
    if (!connectedDevices.has(deviceId)) {
      throw ERRORS.TypedError(
        HardwareErrorCode.BleConnectedError,
        `Device ${deviceId} disconnected during retry`
      );
    }

    logger?.debug('[BLE-Write] Windows write attempt', {
      deviceId,
      attempt,
      context: contextLabel,
    });

    const latestWrite = doGetWriteCharacteristic();
    if (!latestWrite) {
      throw ERRORS.TypedError(
        HardwareErrorCode.RuntimeError,
        `Write characteristic not available for ${deviceId}`
      );
    }

    try {
      await writeCharacteristicWithoutResponse(deviceId, latestWrite, payload);
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : String(e);
      logger?.error('[BLE-Write] Windows write error', {
        deviceId,
        attempt,
        context: contextLabel,
        error: errorMessage,
      });
      // Abort immediately on a Windows pairing/authentication failure. It is
      // never repaired by another write: either the user cancelled the system
      // prompt or the host bond no longer matches the device.
      if (isWindowsPairingFailure(e, { pairingContext: !pairedDevices.has(deviceId) })) {
        const pairingError = createWindowsPairingError(deviceId, e, 'write');
        await abortWindowsPairing(deviceId);
        logger?.info('[NobleBLE] Windows pairing failed, reset link state', {
          deviceId,
          code: pairingError.errorCode,
        });
        throw pairingError;
      }
    }

    // Check if paired already
    if (pairedDevices.has(deviceId)) {
      logger?.info('[BLE-Write] Windows write success (paired, exiting loop)', {
        deviceId,
        attempt,
        context: contextLabel,
      });
      return;
    }

    if (attempt < RETRY_CONFIG.MAX_ATTEMPTS) {
      await wait(timeoutMs);
    }

    if (pairedDevices.has(deviceId)) {
      logger?.info('[BLE-Write] Notification observed during wait (paired), exiting loop', {
        deviceId,
        attempt,
        context: contextLabel,
      });
      return;
    }

    // Try soft refresh first
    try {
      const notifyCharacteristic = deviceCharacteristics.get(deviceId)?.notify;
      await softRefreshSubscription({
        deviceId,
        notifyCharacteristic,
        subscriptionOperations,
        subscribedDevices,
        pairedDevices,
        bondedDevices,
        pairingCanceledDevices,
        onNotificationData: emitRawNotification,
        logger,
      });
      logger?.info('[BLE-Write] Subscription refresh completed', { deviceId });
    } catch (refreshError) {
      const errMsg = refreshError instanceof Error ? refreshError.message : String(refreshError);
      logger?.error('[BLE-Write] Subscription refresh failed', { deviceId, error: errMsg });
    }
  }

  if (pairingCanceledDevices.has(deviceId)) {
    throw createPairingCanceledError();
  }

  // No notification arrived. Keep the GATT link: a Protocol V1 probe miss on a
  // healthy V2 device takes this path, and the following V2 probe still needs
  // the same characteristics. Confirmed pairing failures abort above.
  throw createWindowsPairingNoResponseError(deviceId);
}

async function transmitHexDataToDevice(
  deviceId: string,
  hexData: string,
  options?: NobleBleWriteOptions
): Promise<void> {
  const characteristics = deviceCharacteristics.get(deviceId);
  const peripheral = connectedDevices.get(deviceId);
  if (!peripheral || !characteristics) {
    throw ERRORS.TypedError(
      HardwareErrorCode.BleCharacteristicNotFound,
      `Device ${deviceId} not connected or characteristics not available`
    );
  }
  // Request outstanding: swap the idle clock for the busy backstop.
  armIdleDisconnect(deviceId, BLE_BUSY_BACKSTOP_MS, 'busy-backstop');

  const toBuffer = Buffer.from(hexData, 'hex');
  const doGetWriteCharacteristic = () => deviceCharacteristics.get(deviceId)?.write;
  const packetCapacity = resolveBlePacketCapacity(
    resolveNobleAttMtu(peripheral.mtu),
    BLE_PACKET_SIZE_MAXIMUM,
    BLE_PACKET_SIZE_FALLBACK
  );
  const pacingDelayMs = resolveNobleBleWritePacingDelay(options);

  if (!IS_WINDOWS || pairedDevices.has(deviceId) || options?.oneShot) {
    // macOS / Linux, already paired on Windows, or explicit one-shot write: direct write
    const writeCharacteristic = doGetWriteCharacteristic();
    if (!writeCharacteristic) {
      throw ERRORS.TypedError(
        HardwareErrorCode.BleCharacteristicNotFound,
        `Write characteristic not available for ${deviceId}`
      );
    }
    const writeOnePacket = async (target: Characteristic, chunk: Buffer) => {
      try {
        await writeCharacteristicWithoutResponse(deviceId, target, chunk);
      } catch (e) {
        if (IS_WINDOWS && !pairedDevices.has(deviceId)) {
          const errorMessage = e instanceof Error ? e.message : String(e);
          if (ABORTABLE_WRITE_ERROR_PATTERNS.some(p => p.test(errorMessage))) {
            await unsubscribeNotifications(deviceId).catch(() => {});
            await disconnectDevice(deviceId).catch(() => {});
            discoveredDevices.delete(deviceId);
            subscriptionOperations.set(deviceId, 'idle');
            logger?.info('[NobleBLE] Deep cleanup to reset device state to initial', { deviceId });
            throw ERRORS.TypedError(
              HardwareErrorCode.BleConnectedError,
              `Write failed with abortable error for device ${deviceId}: ${errorMessage}`,
              { writeRejected: true }
            );
          }
        }
        throw e;
      }
    };
    if (toBuffer.length <= packetCapacity) {
      if (pacingDelayMs > 0) await wait(pacingDelayMs);
      await writeOnePacket(writeCharacteristic, toBuffer);
      return;
    }
    // chunked
    for (let offset = 0; offset < toBuffer.length; ) {
      const chunkSize = Math.min(packetCapacity, toBuffer.length - offset);
      const chunk = toBuffer.subarray(offset, offset + chunkSize);
      offset += chunkSize;
      const latest = doGetWriteCharacteristic();
      if (!latest) {
        throw ERRORS.TypedError(
          HardwareErrorCode.BleCharacteristicNotFound,
          `Write characteristic not available for ${deviceId}`
        );
      }
      await writeOnePacket(latest, chunk);
      if (offset < toBuffer.length && pacingDelayMs > 0) {
        await wait(pacingDelayMs);
      }
    }
    return;
  }

  // Windows unpaired path: use loop
  if (toBuffer.length <= packetCapacity) {
    if (pacingDelayMs > 0) await wait(pacingDelayMs);
    await attemptWindowsWriteUntilPaired(deviceId, doGetWriteCharacteristic, toBuffer, 'single');
    return;
  }
  // chunked loop
  for (let offset = 0, idx = 0; offset < toBuffer.length; idx++) {
    const chunkSize = Math.min(packetCapacity, toBuffer.length - offset);
    const chunk = toBuffer.subarray(offset, offset + chunkSize);
    offset += chunkSize;
    await attemptWindowsWriteUntilPaired(
      deviceId,
      doGetWriteCharacteristic,
      chunk,
      `chunk-${idx + 1}`
    );
    if (offset < toBuffer.length && pacingDelayMs > 0) {
      await wait(pacingDelayMs);
    }
  }
}

// Handle discovered device (for general enumeration only)
// A scan that finds nothing costs this much before the direct-connect
// fallback runs. Every advertisement in the 6.5.0 control logs arrived within
// 631ms, so this leaves ~2x headroom while keeping a miss cheap.
const BLE_COLD_CONNECT_SCAN_TIMEOUT_MS = 1500;

// Attempts before a link is written off as unable to serve the OneKey service.
const SERVICE_DISCOVERY_MAX_ATTEMPTS = 2;

// Advertised names, kept for the life of the process: device caches are purged
// on every disconnect, but the family a device belongs to never changes and
// decides which connection strategy is safe for it.
const bleNamesById = new Map<string, string>();

function rememberBleName(deviceId: string, name?: string | null): void {
  const trimmed = name?.trim();
  if (trimmed) {
    bleNamesById.set(deviceId, trimmed);
  }
}

// Noble reuses one Peripheral per id, and on macOS/Windows an event without 0xFF data
// replaces manufacturerData with an empty buffer. Snapshot the color when the OneKey
// advertisement is seen; it is kept like the name because a linked device stops advertising.
const bleColorCodesById = new Map<string, string>();

function rememberBleColorCode(peripheral: Peripheral): void {
  const colorCode = parseOnekeyBleColorCode(peripheral.advertisement?.manufacturerData);
  if (colorCode && bleColorCodesById.get(peripheral.id) !== colorCode) {
    bleColorCodesById.set(peripheral.id, colorCode);
    logger?.debug('[NobleBLE] BLE color code', {
      deviceId: peripheral.id,
      bleColorCode: colorCode,
    });
  }
}

function resolveBleName(deviceId: string): string | undefined {
  const live =
    connectedDevices.get(deviceId)?.advertisement?.localName?.trim() ||
    discoveredDevices.get(deviceId)?.advertisement?.localName?.trim();
  return live || bleNamesById.get(deviceId);
}

/**
 * Pro2/Neo connect by id first: they are unaffected by the stale-session
 * problem and advertise under Find My names a OneKey-filtered scan cannot
 * match. Everything else — Classic family, and any device whose name is not
 * known yet — scans first, because connecting by id can resolve a session the
 * device no longer serves (see setupConnectionAndDiscoverServices).
 */
function shouldConnectByIdFirst(deviceId: string): boolean {
  return isPro2FamilyBleName(resolveBleName(deviceId));
}

function handleDeviceDiscovered(peripheral: Peripheral): void {
  // The color rides in the primary advertisement while the name may only come
  // in a later scan response, so record it before the name-dependent filter.
  if (hasOnekeyCommunicationService(peripheral.advertisement?.serviceUuids)) {
    rememberBleColorCode(peripheral);
  }

  // Only process OneKey candidates for general discovery. Avoid logging every
  // ambient BLE peripheral; it makes Pro2 debugging hard to read.
  if (!isOneKeyPeripheral(peripheral)) {
    return;
  }

  const isNewDevice = !discoveredDevices.has(peripheral.id);
  discoveredDevices.set(peripheral.id, peripheral);
  rememberBleName(peripheral.id, peripheral.advertisement?.localName);
  if (isNewDevice) {
    logger?.debug('[NobleBLE] OneKey BLE device discovered', {
      deviceId: peripheral.id,
      name: peripheral.advertisement?.localName || 'Unknown Device',
      serviceUUIDs: peripheral.advertisement?.serviceUuids || [],
      // 5 = advertises a color slot; 4 = BLE firmware before 1.0.23.
      manufacturerDataLength: peripheral.advertisement?.manufacturerData?.length ?? 0,
      bleColorCode: bleColorCodesById.get(peripheral.id),
    });
  }
}

// Ensure discover listener is properly set up
// This fixes the issue where devices are not found after web-usb communication failures
function ensureDiscoverListener(): void {
  if (!noble) return;

  if (!persistentDiscoverListener) {
    logger?.info('[NobleBLE] Discover listener missing, re-adding it');
    persistentDiscoverListener = (peripheral: Peripheral) => {
      handleDeviceDiscovered(peripheral);
    };
    noble.on('discover', persistentDiscoverListener);
  } else {
    logger?.debug('[NobleBLE] Discover listener already registered');
  }
}

async function waitForNobleScanStop(nobleInstance: NobleModule): Promise<void> {
  await runBleCallbackOperation(callback => nobleInstance.stopScanning(() => callback()), {
    timeoutMs: BLE_CLEANUP_TIMEOUT,
    timeoutBehavior: 'resolve',
  });
}

// Perform targeted scan for a specific device ID
// Uses self-contained local listener pattern - no global state needed
async function performTargetedScan(
  targetDeviceId: string,
  timeoutMs: number = NOBLE_BLE_TARGETED_SCAN_TIMEOUT_MS
): Promise<Peripheral | null> {
  assertBleActive();
  if (!noble) {
    throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'Noble not available');
  }

  // Capture noble reference for use in closures (TypeScript narrowing)
  const nobleInstance = noble;

  logger?.info('[NobleBLE] Starting targeted scan for device:', targetDeviceId);

  return new Promise((resolve, reject) => {
    let settled = false;

    const finish = async (peripheral: Peripheral | null, error?: Error) => {
      if (settled) return;
      settled = true;
      pendingCancellations.delete(cancel);
      if (timeoutId) clearTimeout(timeoutId);
      nobleInstance.removeListener('discover', onDiscover);
      await waitForNobleScanStop(nobleInstance);

      if (error) {
        logger?.error('[NobleBLE] Failed to start targeted scan:', error);
        reject(ERRORS.TypedError(HardwareErrorCode.BleScanError, error.message));
        return;
      }
      assertBleActive();
      if (peripheral) {
        discoveredDevices.set(peripheral.id, peripheral);
      }
      resolve(peripheral);
    };

    // Local discover listener - only matches target device
    const onDiscover = (peripheral: Peripheral) => {
      if (peripheral.id === targetDeviceId && isOneKeyPeripheral(peripheral)) {
        logger?.info('[NobleBLE] Target device found during targeted scan:', {
          id: peripheral.id,
          name: peripheral.advertisement?.localName,
        });
        finish(peripheral).catch(reject);
      }
    };

    const timeoutId = setTimeout(() => {
      logger?.info('[NobleBLE] Targeted scan timeout for device:', targetDeviceId);
      finish(null).catch(reject);
    }, timeoutMs);

    const cancel = () => {
      finish(null, new Error('Noble BLE is shutting down')).catch(reject);
    };
    pendingCancellations.add(cancel);

    // Add local listener for this scan
    nobleInstance.on('discover', onDiscover);

    // Allow repeated advertisements so a service-only packet can be followed by
    // the named scan response needed to validate the target peripheral.
    nobleInstance.startScanning([], true, (error?: Error) => {
      if (error) {
        finish(null, error).catch(reject);
        return;
      }
      logger?.info('[NobleBLE] Targeted scan started for device:', targetDeviceId);
    });
  });
}

// Enumerate devices
async function enumerateDevices(isWindowDestroyed: () => boolean): Promise<DeviceInfo[]> {
  await initializeNoble();

  if (!noble) {
    throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'Noble not available');
  }

  assertBleActive();
  if (isWindowDestroyed()) return [];
  // Capture noble reference for use in closures (TypeScript narrowing)
  const nobleInstance = noble;

  logger?.info('[NobleBLE] Starting device enumeration');

  // Keep prior discoveries when a polling round misses an advertisement.

  // Ensure discover listener is properly set up before scanning
  // This is crucial to fix the issue where devices are not found after web-usb failures
  ensureDiscoverListener();

  return new Promise((resolve, reject) => {
    const devices: DeviceInfo[] = [];
    let settled = false;
    let intervalId: ReturnType<typeof setInterval> | undefined;
    let cleanupPromise: Promise<void> | undefined;

    // Cleanup function: clears timers and waits until Noble confirms scanning
    // has stopped. Resolving enumerate before this callback creates a race with
    // an immediately-following connection attempt.
    const cleanup = () => {
      if (!cleanupPromise) {
        settled = true;
        pendingCancellations.delete(cancel);
        clearTimeout(timeoutId);
        if (intervalId) clearInterval(intervalId);
        cleanupPromise = waitForNobleScanStop(nobleInstance).finally(() => {
          pendingEnumerations.delete(cancel);
        });
      }
      return cleanupPromise;
    };

    // Collect discovered devices into the devices array
    const pushDevice = (peripheral: Peripheral, id: string) => {
      if (devices.some(d => d.id === id)) return;
      devices.push({
        commType: 'electron-ble',
        id,
        name: peripheral.advertisement?.localName || 'Unknown Device',
        state: peripheral.state || 'disconnected',
      });
    };
    // A device kept from an earlier round is pushed before this round's
    // advertisements arrive, so apply colors when the scan resolves.
    const withBleColorCode = (device: DeviceInfo): DeviceInfo => {
      const bleColorCode = bleColorCodesById.get(device.id);
      return bleColorCode ? { ...device, bleColorCode } : device;
    };
    const checkDevices = () => {
      discoveredDevices.forEach(pushDevice);
      // A linked device stops advertising, so the scan never rediscovers it.
      connectedDevices.forEach(pushDevice);
    };

    // Set timeout for scanning — use longer timeout to catch slow-advertising devices like Pro2
    const timeoutId = setTimeout(async () => {
      if (settled) return;
      // Final collection before resolving — catches devices discovered near the deadline
      checkDevices();
      await cleanup();
      logger?.info('[NobleBLE] Scan completed, found devices:', devices.length);
      resolve(devices.map(withBleColorCode));
    }, DEVICE_SCAN_TIMEOUT);

    const cancel = () => cleanup().then(() => resolve([]), reject);
    pendingCancellations.add(cancel);
    pendingEnumerations.add(cancel);

    // Start scanning without a service UUID filter so Pro2 advertisements with
    // short vendor UUIDs can be found. Repeated advertisements are required when
    // the local name arrives in a later scan response; discoveredDevices handles deduplication.
    logger?.info('[NobleBLE] Scanning for OneKey BLE devices');
    nobleInstance.startScanning([], true, async (error?: Error) => {
      if (settled) return;
      if (error) {
        await cleanup();
        logger?.error('[NobleBLE] Failed to start scanning:', error);
        reject(ERRORS.TypedError(HardwareErrorCode.BleScanError, error.message));
        return;
      }

      logger?.info('[NobleBLE] Scanning started for OneKey devices');

      // Check for devices periodically
      intervalId = setInterval(checkDevices, DEVICE_CHECK_INTERVAL);
    });
  });
}

// Stop scanning
async function stopScanning(): Promise<void> {
  if (!noble || nativeReleased) return;
  const nobleInstance = noble;
  await waitForNobleScanStop(nobleInstance);
  logger?.info('[NobleBLE] Scanning stopped');
}

// Clean up all Noble listeners (for app exit)
function cleanupNobleListeners(): void {
  if (!noble) return;

  try {
    if (persistentDiscoverListener) {
      noble.removeListener('discover', persistentDiscoverListener);
      persistentDiscoverListener = null;
    }
    logger?.info('[NobleBLE] Owned Noble listeners cleaned up');
  } catch (error) {
    logger?.error('[NobleBLE] Failed to clean up some listeners:', error);
  }
}

// Get device info - supports both discovered and direct connection modes
function getDevice(deviceId: string): DeviceInfo | null {
  // First check if device was discovered through scanning
  const peripheral = discoveredDevices.get(deviceId);
  if (peripheral) {
    const deviceName = peripheral.advertisement?.localName || 'Unknown Device';
    const mtu = resolveNobleAttMtu(peripheral.mtu);
    return {
      commType: 'electron-ble',
      id: peripheral.id,
      name: deviceName,
      state: peripheral.state || 'disconnected',
      ...(mtu === undefined ? {} : { mtu }),
    };
  }

  // If not discovered, check if it's already connected (direct connection mode)
  const connectedPeripheral = connectedDevices.get(deviceId);
  if (connectedPeripheral) {
    const deviceName = connectedPeripheral.advertisement?.localName || 'Unknown Device';
    const mtu = resolveNobleAttMtu(connectedPeripheral.mtu);
    return {
      commType: 'electron-ble',
      id: connectedPeripheral.id,
      name: deviceName,
      state: connectedPeripheral.state || 'connected',
      ...(mtu === undefined ? {} : { mtu }),
    };
  }

  // For direct connection mode, return a placeholder device info
  // This allows the connection process to proceed without prior discovery
  return {
    commType: 'electron-ble',
    id: deviceId,
    name: 'OneKey Device',
    state: 'disconnected',
  };
}

/**
 * Core service discovery function with timeout and disconnect protection.
 *
 * Design: Uses Promise.race + try/finally pattern instead of flags.
 * - Promisify Noble callbacks → async/await flow control
 * - Promise.race → handle timeout/disconnect racing
 * - try/finally → guaranteed cleanup
 * - No manual flags needed - Promise semantics handle completion
 */
async function discoverServicesAndCharacteristics(
  peripheral: Peripheral
): Promise<CharacteristicPair> {
  assertBleActive();
  // Cleanup resources - will be set up and cleaned in try/finally
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let onDisconnect: (() => void) | undefined;

  const cleanup = () => {
    if (timeoutId) clearTimeout(timeoutId);
    if (onDisconnect) {
      peripheral.removeListener('disconnect', onDisconnect);
      pendingCancellations.delete(onDisconnect);
    }
  };

  // Racing promises for timeout and disconnect
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      logger?.error('[NobleBLE] Service discovery timeout');
      reject(ERRORS.TypedError(HardwareErrorCode.BleServiceNotFound, 'Service discovery timeout'));
    }, SERVICE_DISCOVERY_TIMEOUT);
  });

  const disconnectPromise = new Promise<never>((_, reject) => {
    onDisconnect = () => {
      logger?.error('[NobleBLE] Device disconnected during service discovery');
      reject(
        ERRORS.TypedError(
          HardwareErrorCode.BleServiceNotFound,
          'Device disconnected during service discovery'
        )
      );
    };
    pendingCancellations.add(onDisconnect);
    peripheral.once('disconnect', onDisconnect);
  });

  // Main discovery logic as async function
  const discoveryPromise = (async (): Promise<CharacteristicPair> => {
    // Step 1: Discover the OneKey service by UUID. Filtering is not just a
    // narrowing: an unfiltered discovery is answered from the OS GATT cache, so
    // a device whose stack still advertises and accepts links but no longer
    // serves its application layer still looks healthy — the link comes up, the
    // cached services resolve, the protocol frame goes out and nothing ever
    // answers. A targeted query returns nothing in that state, which is what
    // 6.5.0 relied on to trip the recovery path below (retry, reset, fresh
    // scan) — the sequence that brings such a device back. Pro2/Neo expose the
    // same service UUID, and the selection below only ever accepts that one.
    const services = await new Promise<Service[]>((resolve, reject) => {
      peripheral.discoverServices(ONEKEY_SERVICE_UUIDS, (error, svc) => {
        if (error) {
          logger?.error('[NobleBLE] Service discovery failed:', error);
          reject(ERRORS.TypedError(HardwareErrorCode.BleServiceNotFound, error.message));
        } else {
          resolve(svc);
        }
      });
    });

    assertBleActive();
    if (!services || services.length === 0) {
      throw ERRORS.TypedError(HardwareErrorCode.BleServiceNotFound, 'No OneKey services found');
    }

    logger?.debug('[NobleBLE] services discovered', {
      deviceId: peripheral.id,
      serviceUUIDs: services.map(service => service.uuid),
    });

    // Find OneKey service — Noble may expose 128-bit UUIDs as short UUID keys.
    const service = services.find(s => matchesKnownBleUuid(s.uuid, ONEKEY_SERVICE_UUID_ALIASES));
    if (!service) {
      throw ERRORS.TypedError(HardwareErrorCode.BleServiceNotFound);
    }
    const selectedService = service;
    logger?.debug('[NobleBLE] service selected', {
      deviceId: peripheral.id,
      serviceUuid: selectedService.uuid,
    });
    // Step 2: Discover ALL characteristics (no filter)
    const characteristics = await new Promise<Characteristic[]>((resolve, reject) => {
      selectedService.discoverCharacteristics([], (error, chars) => {
        if (error) {
          logger?.error('[NobleBLE] Characteristic discovery failed:', error);
          reject(ERRORS.TypedError(HardwareErrorCode.BleCharacteristicNotFound, error.message));
        } else {
          resolve(chars);
        }
      });
    });

    // Step 3: Find required characteristics
    let writeCharacteristic: Characteristic | null = null;
    let notifyCharacteristic: Characteristic | null = null;

    for (const characteristic of characteristics) {
      if (matchesKnownBleUuid(characteristic.uuid, ONEKEY_WRITE_UUID_ALIASES)) {
        writeCharacteristic = characteristic;
      } else if (matchesKnownBleUuid(characteristic.uuid, ONEKEY_NOTIFY_UUID_ALIASES)) {
        notifyCharacteristic = characteristic;
      }
    }

    if (!writeCharacteristic || !notifyCharacteristic) {
      logger?.error(
        '[NobleBLE] Missing characteristics - write:',
        !!writeCharacteristic,
        'notify:',
        !!notifyCharacteristic
      );
      throw ERRORS.TypedError(
        HardwareErrorCode.BleCharacteristicNotFound,
        'Required characteristics not found'
      );
    }

    logger?.debug('[NobleBLE] characteristics selected', {
      deviceId: peripheral.id,
      serviceUuid: selectedService.uuid,
      writeUuid: writeCharacteristic.uuid,
      notifyUuid: notifyCharacteristic.uuid,
    });

    return { write: writeCharacteristic, notify: notifyCharacteristic };
  })();

  // Race between discovery, timeout, and disconnect
  // Promise.race ensures first completion wins, others are ignored
  try {
    return await Promise.race([discoveryPromise, timeoutPromise, disconnectPromise]);
  } finally {
    // Guaranteed cleanup regardless of outcome
    cleanup();
  }
}

/**
 * Force reconnect to clear potential connection state issues (GATT cache).
 *
 * IMPORTANT: This function removes all disconnect listeners during reconnect.
 * Caller MUST call setupDisconnectListener() after this function returns.
 */
async function forceReconnectPeripheral(peripheral: Peripheral, deviceId: string): Promise<void> {
  logger?.info('[NobleBLE] Forcing connection reset for device:', deviceId);

  // Step 1: Clean up all device state first
  cleanupDevice(deviceId, undefined, {
    cleanupConnection: true,
    sendDisconnectEvent: false,
    cancelOperations: true,
    reason: 'force-reconnect',
  });

  // Step 2: Force disconnect if connected
  if (peripheral.state === 'connected') {
    await runBleCallbackOperation(
      callback =>
        peripheral.disconnect(() => {
          logger?.info('[NobleBLE] Force disconnect completed');
          callback();
        }),
      { timeoutMs: BLE_CLEANUP_TIMEOUT, timeoutBehavior: 'resolve' }
    );
  }

  // Step 3: Re-establish connection
  await connectPeripheralWithCancellation(peripheral, deviceId);
  logger?.info('[NobleBLE] Force reconnect successful');

  // Wait for connection to stabilize
  await wait(500);

  // NOTE: Caller MUST call setupDisconnectListener() after this function returns
}

// Last resort: Fresh scan to get completely new peripheral object and discover services
async function freshScanAndDiscover(
  deviceId: string,
  webContents: WebContents
): Promise<CharacteristicPair> {
  logger?.info(
    '[NobleBLE] Performing fresh scan to get new peripheral object for device:',
    deviceId
  );

  const freshPeripheral = await performTargetedScan(deviceId);
  if (!freshPeripheral) {
    // Deep cleanup: fresh scan found no device, reset to initial state
    discoveredDevices.delete(deviceId);
    subscriptionOperations.set(deviceId, 'idle');
    logger?.info('[NobleBLE] Deep cleanup before throwing DeviceNotFound (fresh scan null)', {
      deviceId,
    });
    throw ERRORS.TypedError(
      HardwareErrorCode.DeviceNotFound,
      `Device ${deviceId} not found in fresh scan`
    );
  }

  // Update device maps with fresh peripheral
  discoveredDevices.set(deviceId, freshPeripheral);

  // The live-link drop above may have left an unconfirmed disconnect retry; settle
  // it first so its ID-based disconnect cannot tear down this recovery link.
  await awaitOrphanDisconnect(deviceId);
  await settlePendingDisconnectCleanupForConnect(deviceId);
  assertBleActive();

  // Connect to fresh peripheral
  await connectPeripheralWithCancellation(
    freshPeripheral,
    deviceId,
    'Fresh peripheral connection failed: '
  );

  // Setup disconnect listener for fresh peripheral
  setupDisconnectListener(freshPeripheral, deviceId, webContents);

  // Wait for connection to stabilize (fresh peripheral doesn't need GATT cache clearing)
  await wait(500);

  // Attempt service discovery with fresh peripheral
  logger?.info('[NobleBLE] Attempting service discovery with fresh peripheral');
  return discoverServicesAndCharacteristics(freshPeripheral);
}

// Enhanced service discovery with p-retry for robust BLE connection
async function discoverServicesAndCharacteristicsWithRetry(
  peripheral: Peripheral,
  deviceId: string
): Promise<CharacteristicPair> {
  return pRetry(
    async attemptNumber => {
      logger?.info('[NobleBLE] Starting service discovery:', {
        deviceId,
        peripheralState: peripheral.state,
        attempt: attemptNumber,
        maxRetries: SERVICE_DISCOVERY_MAX_ATTEMPTS,
        targetUUIDs: ONEKEY_SERVICE_UUIDS,
      });

      if (attemptNumber > 1) {
        logger?.info(
          `[NobleBLE] Service discovery retry attempt ${attemptNumber}/${SERVICE_DISCOVERY_MAX_ATTEMPTS}`
        );
      }

      // Verify connection state before attempting service discovery
      if (peripheral.state !== 'connected') {
        throw ERRORS.TypedError(
          HardwareErrorCode.BleConnectedError,
          `Device not connected: ${peripheral.state}`
        );
      }

      try {
        return await discoverServicesAndCharacteristics(peripheral);
      } catch (error) {
        logger?.error(
          `[NobleBLE] No services found (attempt ${attemptNumber}/${SERVICE_DISCOVERY_MAX_ATTEMPTS})`
        );

        if (attemptNumber < SERVICE_DISCOVERY_MAX_ATTEMPTS) {
          logger?.error(
            `[NobleBLE] Will retry service discovery (attempt ${
              attemptNumber + 1
            }/${SERVICE_DISCOVERY_MAX_ATTEMPTS})`
          );
        }

        throw error; // p-retry will handle the retry logic
      }
    },
    {
      // One retry, not four. An empty result here is the signature of a device
      // whose stack no longer serves its application layer, and retrying the
      // same link has never recovered it — every observed run failed all the
      // way through. The recovery is the teardown and cold reconnect the caller
      // performs afterwards, so reaching it sooner is what shortens the wait.
      // The single retry stays for a genuinely transient miss.
      retries: SERVICE_DISCOVERY_MAX_ATTEMPTS - 1,
      factor: 1.5,
      minTimeout: 500,
      maxTimeout: 3000,
      onFailedAttempt: error => {
        assertBleActive();
        // This runs after each failed attempt
        logger?.error(`[NobleBLE] Service discovery attempt ${error.attemptNumber} failed:`, {
          message: error.message,
          retriesLeft: error.retriesLeft,
          nextRetryIn: `${Math.min(1000 * 1.5 ** error.attemptNumber, 3000)}ms`,
        });
      },
    }
  );
}

function shouldRethrowConnectionSetupError(error: unknown): boolean {
  const code = (error as { errorCode?: unknown })?.errorCode;
  return (
    code === HardwareErrorCode.BleDeviceDisconnected ||
    code === HardwareErrorCode.BleDeviceBondError ||
    code === HardwareErrorCode.BleDeviceBondedCanceled ||
    code === HardwareErrorCode.BlePeerRemovedPairingInformation ||
    code === HardwareErrorCode.BleBondInvalid
  );
}

/**
 * Setup connection and discover services for a peripheral.
 * Common logic extracted from connectDevice to avoid duplication.
 *
 * @returns CharacteristicPair on success
 * @throws Error on failure (caller should handle cleanup)
 */
async function setupConnectionAndDiscoverServices(
  peripheral: Peripheral,
  deviceId: string,
  webContents: WebContents
): Promise<CharacteristicPair> {
  // Reset the link before any protocol traffic reaches the device. 6.5.0 did
  // this on every cold setup and never produced a protocol-deaf Classic 1S
  // (control log 2026-08-20: 16/16 links answered within ~1s, including after
  // a 15-minute idle). Demoting it to a discovery-failure fallback removed the
  // reset entirely for this device, because discovery always succeeds: the link
  // comes up, GATT resolves from cache, and the device then answers nothing on
  // a session it no longer serves. Costs ~1.3s per cold setup; a kept-alive
  // link with an intact subscription returns before reaching here, so reuse
  // inside a workflow is unaffected.
  try {
    await forceReconnectPeripheral(peripheral, deviceId);
  } catch (resetError) {
    if (shouldRethrowConnectionSetupError(resetError)) {
      throw resetError;
    }
    // A failed reset must not abort the attempt: discovery on the existing
    // link, then the fresh-scan fallback, still have a chance to recover.
    logger?.error('[NobleBLE] Connection reset before discovery failed, continuing', resetError);
  }
  assertBleActive();
  if (pairingCanceledDevices.has(deviceId)) {
    throw createPairingCanceledError();
  }
  setupDisconnectListener(peripheral, deviceId, webContents);

  try {
    return await discoverServicesAndCharacteristicsWithRetry(peripheral, deviceId);
  } catch (discoveryError) {
    if (pairingCanceledDevices.has(deviceId)) {
      throw createPairingCanceledError();
    }
    if (shouldRethrowConnectionSetupError(discoveryError)) {
      throw discoveryError;
    }
    // A connected peripheral does not advertise, so the fresh scan below would
    // only run out its timeout. Drop the link first, then rescan: the cold
    // reconnect is what recovers a device whose stack stopped serving its
    // application layer. Recover here rather than throwing to the caller —
    // one acquire pays ~2s for the rescan, while a thrown error costs the
    // renderer a full retry round trip.
    if (peripheral.state === 'connected') {
      logger?.error(
        '[NobleBLE] Service discovery failed on a live link, dropping it before the fresh scan',
        discoveryError
      );
      await disconnectDevice(deviceId).catch(() => undefined);
    } else {
      logger?.error(
        '[NobleBLE] Service discovery failed, attempting fresh scan...',
        discoveryError
      );
    }
    return freshScanAndDiscover(deviceId, webContents);
  }
}

// Bound probes while a native backend is still waiting for the device.
const DIRECT_CONNECT_TIMEOUT_MS = 2000;
// Floor after a timeout: do not pay the probe on every attempt.
const DIRECT_CONNECT_COOLDOWN_MS = 15_000;
type PendingDirectNativeConnection = {
  cancelNative: () => void;
  abort: (error: unknown) => void;
};
const pendingDirectNativeConnections = new Map<string, PendingDirectNativeConnection>();
const deviceConnectionPromises = new Map<string, Promise<void>>();

function createPairingCanceledError() {
  return ERRORS.TypedError(HardwareErrorCode.BleDeviceBondedCanceled, 'Bluetooth pairing canceled');
}

function isPairingCanceledError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    (error as { errorCode?: unknown }).errorCode === HardwareErrorCode.BleDeviceBondedCanceled
  );
}

/**
 * Connect straight by id, skipping the ~650ms targeted scan. Both native
 * backends support it and emit a `discover` as a side effect: macOS resolves
 * via `retrievePeripheralsWithIdentifiers`, Windows synthesizes one for an
 * unknown address. Returns undefined when unavailable so the caller scans.
 *
 * Ported from the Trezor connector, where it is field-proven.
 */
async function tryDirectConnectById(deviceId: string): Promise<Peripheral | undefined> {
  assertBleActive();
  await awaitOrphanDisconnect(deviceId);
  await settlePendingDisconnectCleanupForConnect(deviceId);
  assertBleActive();
  const nobleInstance = noble;
  if (!nobleInstance?.connectAsync) return undefined;

  // Retain the original listener and late cleanup until the native attempt settles.
  if (hasUnsettledDirectNativeConnect(deviceId)) return undefined;
  const cooldownUntil = directConnectCooldownUntil.get(deviceId) ?? 0;
  if (Date.now() < cooldownUntil) return undefined;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelRace: ((disconnectError?: Error) => void) | undefined;
  let abandoned = false;
  let explicitCancelError: Error | undefined;
  try {
    // The late-orphan guard must attach to THIS pending connect.
    clearLateConnectGuard(deviceId);
    const directPromise = nobleInstance.connectAsync(deviceId);
    const racePromise = new Promise<'timeout' | { cancelled: Error }>(resolve => {
      cancelRace = (disconnectError?: Error) => {
        abandoned = true;
        resolve(disconnectError !== undefined ? { cancelled: disconnectError } : 'timeout');
      };
    });
    const nativeRequest = trackNativeConnection(
      deviceId,
      'direct',
      directPromise
        .then(async late => {
          if ((!abandoned && !nativeRequest.cancelled && !disposing) || nativeReleased) return;
          if (
            connectedDevices.has(deviceId) ||
            hasNewerActiveConnectAttempt(deviceId, nativeRequest.attemptId)
          ) {
            return;
          }
          const peripheral =
            late ?? discoveredDevices.get(deviceId) ?? nobleInstance._peripherals?.get(deviceId);
          await disconnectOrphanedNativeConnection(deviceId, peripheral, 'late-direct-connect');
        })
        .finally(() => pendingDirectNativeConnections.delete(deviceId)),
      (disconnectError?: Error) => {
        abandoned = true;
        if (disconnectError !== undefined && explicitCancelError === undefined) {
          explicitCancelError = disconnectError;
        }
        cancelRace?.(disconnectError);
        cancelNativeConnect(deviceId);
        armLateConnectGuard(deviceId, nativeRequest.attemptId);
      }
    );
    pendingDirectNativeConnections.set(deviceId, {
      cancelNative: () => cancelNativeConnect(deviceId),
      abort: error => {
        nativeRequest.cancel(error instanceof Error ? error : createPairingCanceledError());
      },
    });
    const onAbortOrTimeout = () => {
      nativeRequest.cancel();
    };
    pendingCancellations.add(onAbortOrTimeout);
    timer = setTimeout(onAbortOrTimeout, DIRECT_CONNECT_TIMEOUT_MS);
    try {
      const raced = await Promise.race([directPromise, racePromise]);
      if (pairingCanceledDevices.has(deviceId)) {
        throw createPairingCanceledError();
      }
      if (explicitCancelError !== undefined) {
        throw explicitCancelError;
      }
      if (raced === 'timeout' || disposing) {
        nativeRequest.cancel();
        directConnectCooldownUntil.set(deviceId, Date.now() + DIRECT_CONNECT_COOLDOWN_MS);
        logger?.info('[NobleBLE] Direct connect-by-id timed out, falling back to scan', {
          deviceId,
          attemptId: nativeRequest.attemptId,
        });
        return undefined;
      }
      if (typeof raced === 'object' && raced !== null && 'cancelled' in raced) {
        throw raced.cancelled;
      }
      // Backends emit `discover` as a side effect, so the cache may hold it.
      const peripheral = raced ?? discoveredDevices.get(deviceId);
      if (!peripheral || peripheral.state !== 'connected') return undefined;
      logger?.info('[NobleBLE] Direct connect-by-id succeeded', {
        deviceId,
        attemptId: nativeRequest.attemptId,
      });
      return peripheral;
    } finally {
      pendingCancellations.delete(onAbortOrTimeout);
    }
  } catch (error) {
    if (isPairingCanceledError(error) || pairingCanceledDevices.has(deviceId)) {
      throw isPairingCanceledError(error) ? error : createPairingCanceledError();
    }
    if (explicitCancelError !== undefined) {
      throw explicitCancelError;
    }
    const nativeError = error as NobleBleNativeError;
    if (isCoreBluetoothPeerRemovedPairingError(nativeError)) {
      throw createNobleBleConnectionError(nativeError);
    }
    logger?.info('[NobleBLE] Direct connect-by-id failed, falling back to scan', {
      deviceId,
      error: String(error),
    });
    directConnectCooldownUntil.set(deviceId, Date.now() + DIRECT_CONNECT_COOLDOWN_MS);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

// Connect to device - supports both discovered and direct connection modes
function connectDevice(deviceId: string, webContents: WebContents): Promise<void> {
  // Share the whole attempt so a scan fallback cannot race another caller's native probe.
  const pending = deviceConnectionPromises.get(deviceId);
  if (pending) return pending;
  const connecting = connectDeviceOnce(deviceId, webContents).finally(() => {
    deviceConnectionPromises.delete(deviceId);
  });
  deviceConnectionPromises.set(deviceId, connecting);
  return connecting;
}

async function connectDeviceOnce(deviceId: string, webContents: WebContents): Promise<void> {
  // A new acquire is a fresh pairing attempt: deliver the previous cancel's
  // error to the flow that owned it, not to this one.
  pairingCanceledDevices.delete(deviceId);
  await initializeNoble();
  // Renewal sends CONNECT on every reuse; keep peripheral IDs out of routine INFO logs.
  logger?.info('[NobleBLE] Connect device request:', {
    hasDiscovered: discoveredDevices.has(deviceId),
    hasConnected: connectedDevices.has(deviceId),
    hasCharacteristics: deviceCharacteristics.has(deviceId),
    totalDiscovered: discoveredDevices.size,
    totalConnected: connectedDevices.size,
  });

  // Retained discoveries are display metadata, not proof of a reusable native link.
  // Prefer the live connection when an older discovery exists for the same device.
  let peripheral = connectedDevices.get(deviceId) ?? discoveredDevices.get(deviceId);
  if (peripheral?.state !== 'connected') {
    peripheral = undefined;
  }

  if (!peripheral) {
    if (!noble) {
      throw ERRORS.TypedError(HardwareErrorCode.RuntimeError, 'Noble not available');
    }

    // A live advertisement proves the device holds no link and will open a
    // fresh session; connecting by id resolves through the OS cache instead
    // and can hand back a session the device no longer serves (see
    // setupConnectionAndDiscoverServices). Scanning is also the faster of the
    // two when the device does advertise: ~96ms median against ~784ms for
    // connect-by-id across the field logs. Pro2/Neo keep connect-by-id first
    // because they are unaffected and may advertise under an unmatchable Find
    // My name.
    const byIdFirst = shouldConnectByIdFirst(deviceId);
    logger?.info('[NobleBLE] Resolving device for cold connect', {
      deviceId,
      name: resolveBleName(deviceId) ?? 'unknown',
      strategy: byIdFirst ? 'connect-by-id-first' : 'scan-first',
    });

    const scanForPeripheral = async () => {
      try {
        return (await performTargetedScan(deviceId, BLE_COLD_CONNECT_SCAN_TIMEOUT_MS)) ?? undefined;
      } catch (scanError) {
        logger?.info('[NobleBLE] Targeted scan failed', {
          deviceId,
          error: scanError instanceof Error ? scanError.message : String(scanError),
        });
        return undefined;
      }
    };

    const connectById = async () => {
      const found = await tryDirectConnectById(deviceId);
      if (found) {
        discoveredDevices.set(deviceId, found);
      }
      return found;
    };

    peripheral = byIdFirst ? await connectById() : await scanForPeripheral();
    if (pairingCanceledDevices.has(deviceId)) {
      throw createPairingCanceledError();
    }
    if (!peripheral) {
      // The preferred route came up empty: not advertising (held elsewhere, or
      // silent), or not reachable by id. Try the other one before giving up.
      peripheral = byIdFirst ? await scanForPeripheral() : await connectById();
    }
    if (pairingCanceledDevices.has(deviceId)) {
      throw createPairingCanceledError();
    }
  }

  assertBleActive();
  // At this point, peripheral is guaranteed to be defined
  if (!peripheral) {
    throw ERRORS.TypedError(HardwareErrorCode.DeviceNotFound, `Device ${deviceId} not found`);
  }

  // Also covers the connect-by-id route, whose simulated discovery carries no
  // service UUIDs and therefore never reaches handleDeviceDiscovered.
  rememberBleName(deviceId, peripheral.advertisement?.localName);

  logger?.info('[NobleBLE] Connecting to device');

  // Check if device is already connected
  if (peripheral.state === 'connected') {
    logger?.info('[NobleBLE] Device already connected, skipping connection step');

    // If already connected but not in our connected devices map, add it
    if (!connectedDevices.has(deviceId)) {
      connectedDevices.set(deviceId, peripheral);
    }
    // Re-bind unconditionally (idempotent): on a kept-alive link the disconnect
    // and MTU listeners may still hold the webContents of a soft-restarted
    // renderer, and the reuse fast path below returns before any other setup.
    assertBleActive();
    setupDisconnectListener(peripheral, deviceId, webContents);

    // Check if we already have characteristics for this device
    if (deviceCharacteristics.has(deviceId)) {
      logger?.info('[NobleBLE] Device characteristics already available');

      // ⚠️ CRITICAL FIX: Check for ongoing subscription operations to prevent race conditions
      const ongoingOperation = subscriptionOperations.get(deviceId);
      if (ongoingOperation && ongoingOperation !== 'idle') {
        logger?.info(
          '[NobleBLE] Device has ongoing subscription operation:',
          ongoingOperation,
          'skip reconnect'
        );
        // Ongoing subscription operation, avoid recursive reconnect loop; return and wait for completion
        return;
      }

      // Don't clean up notification state if device is already properly connected
      // The existing notification subscription is still valid and working
      const hasActiveSubscription = subscribedDevices.has(deviceId);
      const hasCallback = notificationCallbacks.has(deviceId);

      if (hasActiveSubscription && hasCallback) {
        logger?.info(
          '[NobleBLE] Device already has active notification subscription, reusing connection'
        );
        return;
      }

      // Only clean up if subscription is broken
      logger?.info(
        '[NobleBLE] Found orphaned characteristics without active subscription, cleaning up'
      );
      const existingCharacteristics = deviceCharacteristics.get(deviceId);
      if (existingCharacteristics) {
        existingCharacteristics.notify.removeAllListeners('data');
      }
      notificationCallbacks.delete(deviceId);
      subscribedDevices.delete(deviceId);
      // Continue to re-setup the connection properly
    }

    // Setup connection and discover services
    try {
      const characteristics = await setupConnectionAndDiscoverServices(
        peripheral,
        deviceId,
        webContents
      );
      assertBleActive();
      deviceCharacteristics.set(deviceId, characteristics);
      logger?.info('[NobleBLE] Device ready for communication:', deviceId);
    } catch (setupError) {
      // The caller re-arms the timer only on success, so a left-up link strands.
      logger?.error('[NobleBLE] Connection setup failed on kept-alive link:', setupError);
      await disconnectDevice(deviceId).catch(() => undefined);
      throw setupError;
    }
    return;
  }

  const connectedPeripheral = peripheral;
  await awaitOrphanDisconnect(deviceId);
  await settlePendingDisconnectCleanupForConnect(deviceId);
  await connectPeripheralWithCancellation(connectedPeripheral, deviceId);
  logger?.info('[NobleBLE] Connected to device:', deviceId);

  // Setup connection and discover services
  try {
    const characteristics = await setupConnectionAndDiscoverServices(
      connectedPeripheral,
      deviceId,
      webContents
    );
    assertBleActive();
    deviceCharacteristics.set(deviceId, characteristics);
    logger?.info('[NobleBLE] Device ready for communication:', deviceId);
  } catch (setupError) {
    logger?.error('[NobleBLE] Connection setup failed:', setupError);
    await disconnectDevice(deviceId).catch(() => undefined);
    throw setupError;
  }
}

// Disconnect device
async function disconnectDevice(deviceId: string): Promise<void> {
  if (nativeReleased) return;
  const pendingConnection = connectingDevices.get(deviceId);
  const pendingCleanup = pendingDisconnectCleanups.get(deviceId);
  const hadNativeConnectRequests = hasNativeConnectRequests(deviceId);
  const peripheral =
    connectedDevices.get(deviceId) ?? pendingConnection?.peripheral ?? pendingCleanup?.peripheral;

  const cancelError = ERRORS.TypedError(
    HardwareErrorCode.BleDeviceDisconnected,
    `Device ${deviceId} connection cancelled`
  );
  // Settle the pending peripheral connection before cancelling native work so a
  // synchronous Noble cancelConnect callback cannot reject with BleConnectedError.
  pendingConnection?.cancel(cancelError);
  cancelNativeConnectRequests(deviceId, cancelError);

  if (!peripheral) {
    if (hadNativeConnectRequests || pendingCleanup) {
      disconnectNativeById(deviceId, 'manual-disconnect-without-peripheral');
      clearPendingDisconnectCleanup(deviceId);
    }
    // A cancelled pairing can leave no link at all while pairedDevices,
    // subscriptions, or a write-loop flag still hold the device. Clean those
    // up so the next acquire starts from a known state.
    cleanupDevice(deviceId, undefined, {
      cleanupConnection: true,
      cleanupDiscoveredCache: false,
      sendDisconnectEvent: false,
      cancelOperations: true,
      reason: 'manual-disconnect-no-link',
    });
    return;
  }

  clearPendingDisconnectCleanup(deviceId);

  const disconnectEntry = deviceDisconnectListeners.get(deviceId);
  if (disconnectEntry) {
    disconnectEntry.peripheral.removeListener('disconnect', disconnectEntry.listener);
    deviceDisconnectListeners.delete(deviceId);
  }

  const confirmed = await disconnectPeripheralWithConfirmation(deviceId, peripheral);
  if (!confirmed) {
    logger?.warn('[NobleBLE] Physical disconnect did not confirm in time', {
      deviceId,
      peripheralState: peripheral.state,
    });
  }
  cleanupDevice(deviceId, undefined, {
    cleanupConnection: true,
    // macOS returns zero GATT services when a previously-disconnected
    // peripheral object is reconnected; drop the discovery cache so the next
    // connect resolves a fresh peripheral (direct connect by id, or scan).
    cleanupDiscoveredCache: true,
    sendDisconnectEvent: false,
    cancelOperations: true,
    reason: 'manual-disconnect',
  });
  if (!confirmed) {
    schedulePendingDisconnectCleanup(deviceId, peripheral);
  }
}

// Unsubscribe from notifications
async function unsubscribeNotifications(deviceId: string): Promise<void> {
  if (nativeReleased) return;
  const peripheral = connectedDevices.get(deviceId);
  const characteristics = deviceCharacteristics.get(deviceId);

  if (!peripheral || !characteristics) {
    return;
  }

  const { notify: notifyCharacteristic } = characteristics;

  logger?.info('[NobleBLE] Unsubscribing from notifications for device:', deviceId);

  // 🔒 Set operation state to prevent race conditions
  subscriptionOperations.set(deviceId, 'unsubscribing');

  try {
    await runBleCallbackOperation(callback => notifyCharacteristic.unsubscribe(callback), {
      timeoutMs: BLE_CLEANUP_TIMEOUT,
      timeoutBehavior: 'resolve',
    });
    logger?.info('[NobleBLE] Notification unsubscription completed');

    // Remove all listeners and clear subscription status
    notifyCharacteristic.removeAllListeners('data');
    notificationCallbacks.delete(deviceId);
    subscribedDevices.delete(deviceId);
  } finally {
    // 🔒 CRITICAL: Always clear operation state (even on error)
    if (!disposing) subscriptionOperations.set(deviceId, 'idle');
  }
}

// Subscribe to notifications
async function subscribeNotifications(
  deviceId: string,
  callback: (data: string) => void
): Promise<void> {
  const peripheral = connectedDevices.get(deviceId);
  const characteristics = deviceCharacteristics.get(deviceId);

  if (!peripheral || !characteristics) {
    throw ERRORS.TypedError(
      HardwareErrorCode.BleCharacteristicNotFound,
      `Device ${deviceId} not connected or characteristics not available`
    );
  }

  const { notify: notifyCharacteristic } = characteristics;

  logger?.info('[NobleBLE] Subscribing to notifications for device:', deviceId);

  // 🔒 CRITICAL: Check operation state FIRST to prevent race conditions
  const opState = subscriptionOperations.get(deviceId);

  logger?.info('[NobleBLE] Subscribe context', {
    deviceId,
    opStateBefore: opState || 'idle',
    paired: false,
    hasController: false,
  });

  // If a subscription is already in progress, dedupe
  if (opState === 'subscribing') {
    logger?.info('[NobleBLE] Subscription already in progress, updating callback only');
    notificationCallbacks.set(deviceId, callback);
    return Promise.resolve();
  }

  // 🚨 CRITICAL: Reject subscribe if unsubscribe is in progress
  // Let upper layer handle retry after device reconnection
  if (opState === 'unsubscribing') {
    logger?.error('[NobleBLE] Cannot subscribe while unsubscribe is in progress', {
      deviceId,
      opState,
    });
    throw ERRORS.TypedError(
      HardwareErrorCode.DeviceBusy,
      `Device ${deviceId} is currently unsubscribing, please retry after reconnection`
    );
  }

  // 🔒 Set operation state to prevent race conditions
  subscriptionOperations.set(deviceId, 'subscribing');

  // Check if already subscribed at the characteristic level
  if (subscribedDevices.get(deviceId)) {
    logger?.info('[NobleBLE] Device already subscribed to characteristic, updating callback only');

    // Just update the callback without re-subscribing
    notificationCallbacks.set(deviceId, callback);

    // 🔒 Clear operation state
    subscriptionOperations.set(deviceId, 'idle');
    return Promise.resolve();
  }

  // Clean up any existing listeners before subscribing
  if (notificationCallbacks.has(deviceId)) {
    logger?.info('[NobleBLE] Cleaning up previous notification listeners');
  }

  // Clean up listeners uniformly (avoid duplicate calls)
  notifyCharacteristic.removeAllListeners('data');

  // Store callback for this device
  notificationCallbacks.set(deviceId, callback);

  // Helper: rebuild a clean application-layer subscription
  async function rebuildAppSubscription(
    deviceId: string,
    notifyCharacteristic: Characteristic
  ): Promise<void> {
    // Listeners already cleaned up above, no need to repeat
    await runBleCallbackOperation(callback => notifyCharacteristic.unsubscribe(callback), {
      timeoutMs: BLE_CLEANUP_TIMEOUT,
      timeoutBehavior: 'resolve',
    });
    assertBleActive();
    await runBleCallbackOperation(callback => notifyCharacteristic.subscribe(callback), {
      timeoutMs: NOBLE_BLE_SUBSCRIBE_TIMEOUT_MS,
      timeoutBehavior: 'reject',
    });

    assertBleActive();
    notifyCharacteristic.on('data', (data: Buffer) => {
      // A user abort stays attached until the write loop observes it. A
      // notification during that window must not look like a successful pair.
      if (pairingCanceledDevices.has(deviceId)) {
        emitRawNotification(deviceId, data);
        return;
      }
      // Windows BLE pairing detection: receiving any data means the link is
      // encrypted, i.e. the device and the host share a valid bond.
      if (!pairedDevices.has(deviceId)) {
        pairedDevices.add(deviceId);
        logger?.info('[NobleBLE] Device paired successfully', { deviceId });
      }
      bondedDevices.add(deviceId);

      emitRawNotification(deviceId, data);
    });
  }

  const subscribeStartedAt = Date.now();
  try {
    await rebuildAppSubscription(deviceId, notifyCharacteristic);
    assertBleActive();
    subscribedDevices.set(deviceId, true);
    logger?.info('[NobleBLE] Notification subscription active', {
      deviceId,
      ms: Date.now() - subscribeStartedAt,
    });
  } catch (error) {
    const nativeError = error as NobleBleNativeError;
    if (isWindowsPairingFailure(nativeError, { pairingContext: !pairedDevices.has(deviceId) })) {
      const pairingError = createWindowsPairingError(deviceId, nativeError, 'subscribe');
      await abortWindowsPairing(deviceId);
      throw pairingError;
    }
    if (
      nativeError.nativeErrorCode === 15 &&
      nativeError.nativeErrorDomain === 'CBATTErrorDomain'
    ) {
      throw ERRORS.TypedError(
        HardwareErrorCode.BleDeviceNotBonded,
        HardwareErrorCodeMessage[HardwareErrorCode.BleDeviceNotBonded],
        { nativeErrorMessage: `Notification subscription failed: ${nativeError.message}` }
      );
    }
    throw createNobleBleConnectionError(nativeError, 'Notification subscription failed: ');
  } finally {
    // 🔒 CRITICAL: Always clear operation state (even on error)
    if (!disposing) subscriptionOperations.set(deviceId, 'idle');
  }
}

// Setup IPC handlers
export function setupNobleBleHandlers(webContents: WebContents): void {
  if (disposing) return;
  let windowDestroyed = false;
  try {
    // @ts-ignore – electron-log is only available at runtime
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    logger = require('electron-log') as Logger;

    // @ts-ignore – electron is only available at runtime
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const { ipcMain } = require('electron') as { ipcMain: IpcMain };

    const channels = new Set<string>();
    removeIpcHandlers = () => channels.forEach(channel => ipcMain.removeHandler(channel));

    // Electron throws on duplicate channels and setup re-runs on soft restart.
    const handle: IpcMain['handle'] = (channel, listener) => {
      channels.add(channel);
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, async (...args) => {
        try {
          // A replacement renderer must not race the old renderer's shared-state cleanup.
          if (windowCleanup) await windowCleanup;
          assertBleActive();
          if (windowDestroyed) {
            throw ERRORS.TypedError(
              HardwareErrorCode.BleDeviceDisconnected,
              'BLE window destroyed'
            );
          }
          return await Promise.resolve(listener(...args));
        } catch (error) {
          return createNobleBleIpcErrorResponse(error);
        }
      });
    };

    safeLog(logger, 'info', 'Setting up Noble BLE IPC handlers');

    // Handle enumerate request
    handle(EOneKeyBleMessageKeys.NOBLE_BLE_ENUMERATE, async () => {
      try {
        const devices = await enumerateDevices(() => windowDestroyed);
        safeLog(logger, 'debug', 'Enumeration completed', {
          count: devices.length,
          devices: devices.map(device => ({ id: device.id, name: device.name })),
        });
        return devices;
      } catch (error) {
        safeLog(logger, 'error', 'Enumeration failed:', error);
        throw error;
      }
    });

    // Handle stop scan request
    handle(EOneKeyBleMessageKeys.NOBLE_BLE_STOP_SCAN, async () => {
      await stopScanning();
    });

    // Handle get device request
    handle(
      EOneKeyBleMessageKeys.NOBLE_BLE_GET_DEVICE,
      (_event: IpcMainInvokeEvent, deviceId: string) => getDevice(deviceId)
    );

    // Handle connect request
    handle(
      EOneKeyBleMessageKeys.NOBLE_BLE_CONNECT,
      async (_event: IpcMainInvokeEvent, deviceId: string) => {
        logger?.info('[NobleBLE] IPC CONNECT request received:', {
          hasPeripheral: connectedDevices.has(deviceId),
          hasCharacteristics: deviceCharacteristics.has(deviceId),
          totalConnectedDevices: connectedDevices.size,
        });
        // Must not fire mid-connect (pairing can take ~30s).
        clearIdleDisconnect(deviceId);
        // A fired timer must settle first, or the fast path returns a dying link.
        await awaitIdleDisconnect(deviceId);
        await awaitOrphanDisconnect(deviceId);
        await settlePendingDisconnectCleanupForConnect(deviceId);
        try {
          await connectDevice(deviceId, webContents);
        } finally {
          // This timer is the only thing that frees a kept-alive link.
          if (connectedDevices.has(deviceId)) {
            armIdleDisconnect(deviceId, BLE_BUSY_BACKSTOP_MS, 'busy-backstop');
          }
        }
      }
    );

    // Logical release: start the idle countdown, keep the link for the next call.
    handle(
      EOneKeyBleMessageKeys.NOBLE_BLE_RELEASE,
      (_event: IpcMainInvokeEvent, deviceId: string, keepSession?: boolean) => {
        if (!connectedDevices.has(deviceId)) return;
        // Mid-flow caller will be back; the short window would cut an update.
        if (keepSession) {
          armIdleDisconnect(deviceId, BLE_BUSY_BACKSTOP_MS, 'busy-backstop');
          return;
        }
        armIdleDisconnect(deviceId);
      }
    );

    // Handle disconnect request
    handle(
      EOneKeyBleMessageKeys.NOBLE_BLE_DISCONNECT,
      async (_event: IpcMainInvokeEvent, deviceId: string) => {
        await disconnectDevice(deviceId);
      }
    );

    // Handle write request
    handle(
      EOneKeyBleMessageKeys.NOBLE_BLE_WRITE,
      async (
        _event: IpcMainInvokeEvent,
        deviceId: string,
        hexData: string,
        options?: NobleBleWriteOptions
      ) => {
        await transmitHexDataToDevice(deviceId, hexData, options);
      }
    );

    // Handle subscribe request
    handle(
      EOneKeyBleMessageKeys.NOBLE_BLE_SUBSCRIBE,
      async (_event: IpcMainInvokeEvent, deviceId: string) => {
        await subscribeNotifications(deviceId, (data: string) => {
          // Send data back to renderer process
          webContents.send(EOneKeyBleMessageKeys.NOBLE_BLE_NOTIFICATION, deviceId, data);
        });
        // Still acquiring (in flight) — busy backstop, not the idle clock.
        armIdleDisconnect(deviceId, BLE_BUSY_BACKSTOP_MS, 'busy-backstop');
      }
    );

    // Handle unsubscribe request
    handle(
      EOneKeyBleMessageKeys.NOBLE_BLE_UNSUBSCRIBE,
      async (_event: IpcMainInvokeEvent, deviceId: string) => {
        await unsubscribeNotifications(deviceId);
        armIdleDisconnect(deviceId);
      }
    );

    // Handle cancel pairing. The OS prompt belongs to an operation that may
    // still be connecting, so a connected-only sweep leaves the pending native
    // connect (and every pairing transient) alive until the app restarts.
    handle(EOneKeyBleMessageKeys.NOBLE_BLE_CANCEL_PAIRING, async () => {
      const deviceIds = new Set<string>([
        ...connectedDevices.keys(),
        ...connectingDevices.keys(),
        ...pairedDevices,
        ...pendingDirectNativeConnections.keys(),
        ...deviceConnectionPromises.keys(),
      ]);
      logger?.info('[NobleBLE] Cancel pairing invoked', {
        platform: process.platform,
        deviceCount: deviceIds.size,
      });

      for (const deviceId of deviceIds) {
        try {
          pairingCanceledDevices.add(deviceId);
          clearIdleDisconnect(deviceId);
          const pairingCanceled = createPairingCanceledError();
          const pendingDirect = pendingDirectNativeConnections.get(deviceId);
          pendingDirect?.abort(pairingCanceled);
          try {
            pendingDirect?.cancelNative();
          } catch (error) {
            logger?.debug('[NobleBLE] Direct connect cancellation failed', {
              deviceId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          const pendingConnection = connectingDevices.get(deviceId);
          pendingConnection?.cancel(pairingCanceled);
          if (typeof pendingConnection?.peripheral.cancelConnect === 'function') {
            try {
              pendingConnection.peripheral.cancelConnect();
            } catch (error) {
              logger?.debug('[NobleBLE] Native connect cancellation failed', {
                deviceId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          // A fired keep-alive teardown must settle before this one touches the
          // same native link.
          await awaitIdleDisconnect(deviceId);
          await unsubscribeNotifications(deviceId).catch(() => {});
          await disconnectDevice(deviceId).catch(() => {});
          discoveredDevices.delete(deviceId);
          pairedDevices.delete(deviceId);
          directConnectCooldownUntil.delete(deviceId);
        } catch (e) {
          logger?.error('[NobleBLE] Cancel pairing cleanup failed', { deviceId, error: e });
        }
      }
      // Nothing may survive a user abort; a leaked entry here is what made the
      // next attempt skip the Windows pairing loop.
      pairedDevices.clear();
    });

    // Handle Bluetooth availability check request
    handle(EOneKeyBleMessageKeys.BLE_AVAILABILITY_CHECK, async () => {
      try {
        const bluetoothStatus = await checkBluetoothAvailability();
        safeLog(logger, 'info', 'Bluetooth availability check completed:', bluetoothStatus);
        return bluetoothStatus;
      } catch (error) {
        safeLog(logger, 'error', 'Bluetooth availability check failed:', error);
        return {
          available: false,
          state: 'error',
          unsupported: false,
          initialized: false,
        };
      }
    });

    // Window cleanup also runs during renderer soft restart; native release belongs to app quit.
    webContents.on('destroyed', () => {
      windowDestroyed = true;
      if (disposing) return;
      safeLog(logger, 'info', 'Cleaning up Noble BLE handlers');
      const previousCleanup = windowCleanup;
      // Cancel before yielding so old timers cannot stop a replacement renderer's scan.
      const enumerations = Array.from(pendingEnumerations, cancel => cancel());
      windowCleanup = (async () => {
        if (previousCleanup) await previousCleanup;
        await Promise.allSettled(enumerations);
        if (disposing) return;
        const deviceIds = Array.from(connectedDevices.keys());
        for (const deviceId of deviceIds) {
          if (disposing) return;
          await unsubscribeNotifications(deviceId).catch(() => undefined);
          if (disposing) return;
          await disconnectDevice(deviceId).catch(() => undefined);
        }

        if (disposing) return;
        await stopScanning().catch(() => undefined);
        // persistentStateListener is process-lifetime, NOT per-window: this
        // destroy handler also fires on a renderer soft restart, and removing
        // the listener here permanently killed poweredOff/poweredOn
        // reconciliation for the rest of the process (nothing re-registers it:
        // initializeNoble early-returns once noble is loaded). The null-guard
        // in setupPersistentStateListener keeps it deduped to one instance.
        cleanupNobleListeners();
        discoveredDevices.clear();
        safeLog(logger, 'info', 'Noble BLE cleanup completed');
      })().catch(error => {
        safeLog(logger, 'error', 'Noble BLE cleanup failed', error);
      });
    });

    safeLog(logger, 'info', 'Noble BLE IPC handlers setup completed');
  } catch (error) {
    console.error('[NobleBLE] Failed to setup IPC handlers:', error);
    throw error;
  }
}

/**
 * Terminal, bounded cleanup while the Node environment is still alive.
 * If Noble is shared with another transport, releaseNoble must queue the instance
 * and call stop() once after every transport has finished its cleanup.
 */
export function disposeNobleBleSupport(
  releaseNoble: (instance: { stop(): void }) => void = instance => instance.stop()
): Promise<void> {
  if (disposePromise) return disposePromise;
  disposing = true;
  removeIpcHandlers?.();
  const instance = noble;
  const deviceIds = new Set([
    ...connectedDevices.keys(),
    ...connectingDevices.keys(),
    ...pendingDisconnectCleanups.keys(),
  ]);
  const pendingPeripherals = Array.from(
    new Set([
      ...Array.from(connectingDevices.values(), pending => pending.peripheral),
      ...Array.from(pendingDisconnectCleanups.values())
        .map(entry => entry.peripheral)
        .filter((peripheral): peripheral is Peripheral => Boolean(peripheral)),
    ])
  );
  for (const id of Array.from(pendingDisconnectCleanups.keys())) {
    clearPendingDisconnectCleanup(id);
  }
  clearAllLateConnectGuards();
  for (const cancel of pendingCancellations) cancel();
  for (const id of idleDisconnectTimers.keys()) clearIdleDisconnect(id);
  for (const pending of connectingDevices.values()) {
    pending.cancel(
      ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected, 'Noble BLE is shutting down')
    );
  }
  const connections = getAllNativeConnectRequests();
  for (const connection of connections) {
    try {
      connection.cancel();
    } catch (error) {
      logger?.warn('[NobleBLE] Native connect cancellation failed', error);
    }
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  disposePromise = (async () => {
    try {
      await Promise.race([
        Promise.allSettled([
          windowCleanup,
          ...connections.map(connection => connection.settled),
          ...orphanDisconnectInFlight.values(),
          stopScanning(),
          ...pendingPeripherals.map(peripheral =>
            runBleCallbackOperation(callback => peripheral.disconnect(() => callback()), {
              timeoutMs: BLE_DISCONNECT_CONFIRM_TIMEOUT_MS,
              timeoutBehavior: 'resolve',
            })
          ),
          ...Array.from(deviceIds, async id => {
            await unsubscribeNotifications(id).catch(() => undefined);
            await disconnectDevice(id).catch(() => undefined);
          }),
        ]),
        new Promise<void>(resolve => {
          timeout = setTimeout(() => {
            logger?.warn('[NobleBLE] Process dispose timed out; releasing native manager');
            resolve();
          }, 3500);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
      // Bounded cleanup may finish before a broken native callback; it must stay inert afterwards.
      nativeReleased = true;
      cleanupNobleListeners();
      if (instance && persistentStateListener) {
        instance.removeListener('stateChange', persistentStateListener);
        persistentStateListener = null;
      }
      for (const id of deviceIds) cleanupDevice(id);
      clearAllLateConnectGuards();
      for (const id of Array.from(pendingDisconnectCleanups.keys())) {
        clearPendingDisconnectCleanup(id);
      }
      busyBackstopDeadlines.clear();
      discoveredDevices.clear();
      directConnectCooldownUntil.clear();
      bondedDevices.clear();
      pairingCanceledDevices.clear();
      if (instance) releaseNoble(instance);
      logger?.info('[NobleBLE] Process dispose completed');
    }
  })();
  return disposePromise;
}
