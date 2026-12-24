import {
  type BleConnectIdOptions,
  isCaseInsensitiveBleConnectId,
  isSameBleConnectId,
  normalizeBleConnectId,
} from '@onekeyfe/hd-shared';

import { DataManager } from '../data-manager';

const CASE_INSENSITIVE_BLE_ENVS = new Set(['react-native', 'desktop-web-ble']);

export const isCaseInsensitiveBleEnv = (env?: string | null): boolean =>
  typeof env === 'string' && CASE_INSENSITIVE_BLE_ENVS.has(env);

const resolveNormalizationEligibility = (options?: BleConnectIdOptions): boolean => {
  if (options?.commType !== undefined && options.commType !== null && options.commType !== '') {
    return true;
  }
  const env = DataManager.getSettings?.('env');
  return isCaseInsensitiveBleEnv(env);
};

export const isCoreBleConnectIdFoldable = (
  connectId?: string | null,
  options?: BleConnectIdOptions
): boolean => {
  if (!connectId) return false;
  if (!resolveNormalizationEligibility(options)) return false;
  return isCaseInsensitiveBleConnectId(connectId, options);
};

/**
 * Canonical transport/descriptor representation for a BLE connectId in the current env:
 * - react-native: UPPERCASE for recognized BLE locators (iOS UUID & Android MAC)
 * - desktop-web-ble: lowercase for recognized BLE locators (Noble)
 * - lowlevel / webble / USB / unknown: untouched exact string
 */
export const canonicalizeCoreBleConnectId = (
  connectId: string,
  options?: BleConnectIdOptions
): string => {
  if (!connectId) return '';
  if (!isCoreBleConnectIdFoldable(connectId, options)) {
    return connectId;
  }
  const env = DataManager.getSettings?.('env');
  if (env === 'react-native') {
    return normalizeBleConnectId(connectId, 'upper', options);
  }
  if (env === 'desktop-web-ble') {
    return normalizeBleConnectId(connectId, 'lower', options);
  }
  return connectId;
};

/**
 * Returns a canonical internal lookup key for a connectId.
 * Recognized BLE locator formats (UUID, colon MAC, 12-32 hex) are folded to
 * lowercase only when the explicit descriptor `commType` (`ble` | `electron-ble`)
 * or active environment (`react-native` | `desktop-web-ble`) establishes
 * case-insensitive BLE locator semantics. `lowlevel`, `webble`, USB paths,
 * zero-filled placeholders, and unknown environments stay verbatim.
 */
export const getCoreConnectIdKey = (connectId: string, options?: BleConnectIdOptions): string => {
  if (!connectId) return '';
  if (!isCoreBleConnectIdFoldable(connectId, options)) return connectId;
  return normalizeBleConnectId(connectId, 'lower', options);
};

/**
 * Matches two connectIds/paths for internal Core routing & lifecycle maps.
 * Preserves exact equality for USB/bootloader/WebBLE/lowlevel opaque IDs and adds
 * case-insensitive matching only when eligible for recognized BLE locator formats.
 */
export const matchesCoreConnectId = (
  left?: string | null,
  right?: string | null,
  options?: BleConnectIdOptions
): boolean => {
  if (!left || !right) return false;
  if (left === right) return true;
  if (!resolveNormalizationEligibility(options)) return false;
  return (
    isCaseInsensitiveBleConnectId(left, options) &&
    isCaseInsensitiveBleConnectId(right, options) &&
    isSameBleConnectId(left, right, options)
  );
};

/**
 * Matches a stored device/task identifier against an unqualified caller `connectId`.
 * In non-BLE-folding environments (such as `lowlevel`), unqualified cancellation stays
 * strictly exact so a WebBLE connectId cannot fold onto an unrelated BLE task.
 */
export const matchesUnqualifiedCoreConnectId = (
  candidate?: string | null,
  connectId?: string | null,
  options?: BleConnectIdOptions
): boolean => {
  if (!candidate || !connectId) return false;
  if (candidate === connectId) return true;
  if (!isCaseInsensitiveBleEnv(DataManager.getSettings?.('env'))) return false;
  return matchesCoreConnectId(candidate, connectId, options);
};
