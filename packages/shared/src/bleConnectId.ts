const BLE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLE_COLON_MAC_PATTERN = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const BLE_COMPACT_HEX_PATTERN = /^[0-9a-f]{12,32}$/i;
const ZERO_PLACEHOLDER_PATTERN = /^0+(?:[-:]0+)*$/;

const CASE_INSENSITIVE_BLE_COMM_TYPES = new Set(['ble', 'electron-ble']);

export type BleConnectIdTargetCase = 'upper' | 'lower';

export type BleConnectIdOptions = {
  commType?: string | null;
};

const isZeroPlaceholderBleConnectId = (trimmed: string): boolean =>
  ZERO_PLACEHOLDER_PATTERN.test(trimmed);

const supportsCaseInsensitiveBleCommType = (commType?: string | null): boolean => {
  if (commType == null || commType === '') return true;
  return CASE_INSENSITIVE_BLE_COMM_TYPES.has(commType.trim().toLowerCase());
};

/**
 * Returns true only for recognized case-insensitive BLE locator formats:
 * - Hyphenated UUID (8-4-4-4-12 hex, e.g. iOS CoreBluetooth peripheral UUID)
 * - Colon-separated MAC (XX:XX:XX:XX:XX:XX hex, e.g. Android BLE address)
 * - Compact hex ID (12-32 hex chars, e.g. macOS/Windows/Linux Noble peripheral ID)
 *
 * Rejects empty/whitespace strings, zero-filled placeholders, Chromium WebBLE
 * Base64 IDs, non-BLE transport types (when `options.commType` is provided),
 * and arbitrary strings.
 */
export function isCaseInsensitiveBleConnectId(
  id?: string | null,
  options?: BleConnectIdOptions
): boolean {
  if (typeof id !== 'string') {
    return false;
  }
  const trimmed = id.trim();
  if (!trimmed || isZeroPlaceholderBleConnectId(trimmed)) {
    return false;
  }
  if (!supportsCaseInsensitiveBleCommType(options?.commType)) {
    return false;
  }
  return (
    BLE_UUID_PATTERN.test(trimmed) ||
    BLE_COLON_MAC_PATTERN.test(trimmed) ||
    BLE_COMPACT_HEX_PATTERN.test(trimmed)
  );
}

/**
 * Returns the trimmed canonical form for recognized BLE locator formats only.
 * Unrecognized strings (such as opaque WebBLE Base64 IDs, USB paths, or zero
 * placeholders) are returned trimmed without case conversion.
 */
export function normalizeBleConnectId(
  id: string,
  targetCase?: BleConnectIdTargetCase,
  options?: BleConnectIdOptions
): string {
  if (typeof id !== 'string') {
    return '';
  }
  const trimmed = id.trim();
  if (!isCaseInsensitiveBleConnectId(trimmed, options)) {
    return trimmed;
  }
  return (targetCase ?? 'lower') === 'upper' ? trimmed.toUpperCase() : trimmed.toLowerCase();
}

/**
 * Compares two BLE connectIds for equivalence.
 * - Blank or zero-filled placeholder IDs always return false.
 * - Recognized BLE locator formats match case-insensitively (when compatible with `options.commType`).
 * - Opaque WebBLE Base64 IDs and other non-BLE locators require exact trimmed equality.
 */
export function isSameBleConnectId(
  a?: string | null,
  b?: string | null,
  options?: BleConnectIdOptions
): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const left = a.trim();
  const right = b.trim();
  if (!left || !right) {
    return false;
  }
  if (isZeroPlaceholderBleConnectId(left) || isZeroPlaceholderBleConnectId(right)) {
    return false;
  }
  if (
    isCaseInsensitiveBleConnectId(left, options) &&
    isCaseInsensitiveBleConnectId(right, options)
  ) {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}
