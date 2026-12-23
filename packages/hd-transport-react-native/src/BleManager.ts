import BleUtilsModule from '@onekeyfe/react-native-ble-utils';
import { ERRORS, HardwareErrorCode, normalizeBleConnectId } from '@onekeyfe/hd-shared';

import { bleLogger } from './logger';

import type { Peripheral } from '@onekeyfe/react-native-ble-utils';

const Logger = bleLogger;
const BleUtils =
  (BleUtilsModule as typeof BleUtilsModule & { default?: typeof BleUtilsModule }).default ??
  BleUtilsModule;

// Android BluetoothDevice.EXTRA_UNBOND_REASON values.
const bondFailureReasons: Record<number, string> = {
  1: 'authentication_failed',
  2: 'rejected',
  3: 'canceled',
  4: 'device_unreachable',
  5: 'discovery_in_progress',
  6: 'timeout',
  7: 'repeated_attempts',
  8: 'remote_canceled',
  9: 'removed',
};

/**
 * get the device basic info of connected devices
 * @param serviceUuids
 * @returns {Promise<[string[]]>}
 */
export const getConnectedDeviceIds = (serviceUuids: string[]) =>
  BleUtils.getConnectedPeripherals(serviceUuids);

export const getBondedDevices = () => BleUtils.getBondedPeripherals();

export const pairDevice = (macAddress: string) =>
  BleUtils.pairDevice(normalizeBleConnectId(macAddress, 'upper'));

const SYSTEM_BONDING_RESTART_WINDOW_MS = 1500;

const createBondFailureError = (bondState: Peripheral['bondState']) => {
  const nativeReason =
    'reason' in bondState && typeof bondState.reason === 'number' ? bondState.reason : undefined;
  const reason =
    nativeReason === undefined ? 'unknown' : bondFailureReasons[nativeReason] ?? 'unknown';
  const params = {
    phase: 'bond',
    reason,
    ...(nativeReason === undefined ? {} : { nativeReason }),
  };
  if (reason === 'timeout') {
    // Connection timeouts are retried by Core; pairing requires a new user attempt.
    return ERRORS.TypedError(
      HardwareErrorCode.BleDeviceNotBonded,
      'Bluetooth pairing timed out',
      params
    );
  }
  if (reason === 'canceled') {
    return ERRORS.TypedError(
      HardwareErrorCode.BleDeviceBondedCanceled,
      'Bluetooth pairing canceled',
      params
    );
  }
  return ERRORS.TypedError(
    HardwareErrorCode.BleDeviceNotBonded,
    'Bluetooth pairing failed',
    params
  );
};

export const onDeviceBondState = (
  bleMacAddress: string,
  signal?: AbortSignal,
  options?: { systemInitiated?: boolean }
): Promise<Peripheral | undefined> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected));
      return;
    }
    let pendingFailure: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timeout) {
        clearTimeout(timeout);
      }
      if (pendingFailure) clearTimeout(pendingFailure);
      if (cleanupListener) cleanupListener();
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(ERRORS.TypedError(HardwareErrorCode.BleDeviceDisconnected));
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    const timeout = setTimeout(() => {
      cleanup();
      reject(
        ERRORS.TypedError(HardwareErrorCode.BleDeviceNotBonded, 'Bluetooth pairing timed out', {
          phase: 'bond',
          reason: 'timeout',
        })
      );
    }, 60 * 1000);

    const cleanupListener = BleUtils.onDeviceBondState(peripheral => {
      if (peripheral.id?.toLowerCase() !== bleMacAddress.toLowerCase()) {
        return;
      }
      const { bondState } = peripheral;

      const hasBonded = bondState.preState === 'BOND_BONDING' && bondState.state === 'BOND_BONDED';
      const hasFailed = bondState.preState === 'BOND_BONDING' && bondState.state === 'BOND_NONE';
      const hasRestarted = bondState.preState === 'BOND_NONE' && bondState.state === 'BOND_BONDING';
      Logger.debug('onDeviceBondState bondState:', bondState);
      if (hasBonded) {
        cleanup();
        resolve(peripheral);
      } else if (hasRestarted && pendingFailure) {
        clearTimeout(pendingFailure);
        pendingFailure = undefined;
      } else if (hasFailed && options?.systemInitiated) {
        // Android can briefly remove the old bond before continuing an
        // already-running system pairing. The original overall deadline stays.
        if (pendingFailure) clearTimeout(pendingFailure);
        pendingFailure = setTimeout(() => {
          cleanup();
          reject(createBondFailureError(bondState));
        }, SYSTEM_BONDING_RESTART_WINDOW_MS);
      } else if (hasFailed) {
        cleanup();
        reject(createBondFailureError(bondState));
      }
    });
  });
