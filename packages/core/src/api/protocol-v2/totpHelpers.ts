import { ERRORS, HardwareErrorCode, createDeviceNotSupportMethodError } from '@onekeyfe/hd-shared';
import { DeviceSessionPinType, TotpAlgorithm } from '@onekeyfe/hd-transport';

import {
  requestProtocolV2DeviceStatus,
  supportsProtocolV2Message,
} from '../../protocols/protocol-v2/features';

import type { Device } from '../../device/Device';
import type { DeviceStatus, TotpRecord } from '@onekeyfe/hd-transport';

export const TOTP_WIRE_IDS = {
  // Real firmware-pro2 (origin/feat/utc_sync df93eb5b6) Device Control wire IDs:
  DeviceTimeSync: 60470,
  DeviceTimeGet: 60471,
  DeviceTime: 60472,
  // Real firmware-pro2 (guowei0105/feat/pro2-totp-authenticator 761480ea9) TOTP wire IDs:
  TotpCountGet: 61800,
  TotpCount: 61801,
  TotpImport: 61802,
  TotpImportResult: 61803,
  TotpExport: 61804,
  TotpExportResult: 61805,
} as const;

export const TOTP_ERROR_SUBCODE = {
  None: 0,
  CapacityFull: 1,
  InsufficientCapacity: 2,
  ActionCancelled: 3,
  MainPinRequired: 4,
  PinInvalid: 5,
  SessionExpired: 6,
  SessionInvalid: 7,
  InvalidAccountData: 8,
  Busy: 9,
  DeviceLocked: 10,
  Timeout: 11,
  PersistFailed: 12,
} as const;

export const TOTP_MAX_ACCOUNTS_DEFAULT = 50;
export const TOTP_HOST_CHUNK_MAX = 2;
export const TOTP_DEFAULT_PERIOD = 30;
export const TOTP_MIN_SECRET_BYTES = 10;
export const TOTP_MAX_SECRET_BYTES = 128;
export const TOTP_MAX_LABEL_BYTES = 128;
export const TOTP_DEFAULT_CONFIRM_TIMEOUT_MS = 120_000;
// Firmware allows up to 120s for on-device export confirmation + 180s for fresh main PIN
// verification, followed by SE snapshot read before returning the first TotpExportResult page.
export const TOTP_EXPORT_AUTH_TIMEOUT_MS = 360_000;
export const TOTP_MAX_TIMEOUT_MS = 600_000;
export const TOTP_CHUNK_TIMEOUT_MS = 30_000;
export const TOTP_SILENT_SYNC_TIMEOUT_MS = 10_000;

export type TotpAlgorithmName = 'SHA1' | 'SHA256' | 'SHA512';
export type TotpAlgorithmInput = TotpAlgorithmName | TotpAlgorithm;
export type TotpDigitsValue = 6 | 8;
export type DeviceTimeSyncModeName = 'manual_confirm' | 'background_silent';
export type DeviceTimeSyncModeInput = DeviceTimeSyncModeName;

export type TotpAccountImportInput = {
  issuer?: string;
  account: string;
  /** Raw secret bytes (10..128 bytes) or lowercase/uppercase hex string. */
  secret: string | Uint8Array;
  algorithm?: TotpAlgorithmInput;
  digits?: TotpDigitsValue;
  period?: number;
};

export type DeviceTotpGetStatusParams = {
  timeoutMs?: number;
};

export type DeviceTotpStatusResult = {
  usedCount: number;
  maxCount: number;
  remainingCount: number;
  isFull: boolean;
};

export type DeviceTotpImportParams = {
  accounts: TotpAccountImportInput[];
  timeoutMs?: number;
};

export type DeviceTotpImportResult = {
  importedCount: number;
  nextUnknown: boolean;
  usedCount: number;
  maxCount: number;
  batchId: number;
};

export type TotpExportSecretItem = {
  recordId: number;
  issuer: string;
  account: string;
  /** Raw secret encoded as lowercase hex. */
  secretHex: string;
  algorithm: TotpAlgorithmName;
  digits: TotpDigitsValue;
  period: number;
};

export type DeviceTotpExportParams = {
  timeoutMs?: number;
};

export type DeviceTotpExportResult = {
  total: number;
  batchId: number;
  accounts: TotpExportSecretItem[];
};

export type DeviceTimeSyncParams = {
  /** Unix timestamp in seconds (matches firmware-pro2 DeviceTimeSync.unix_second). Defaults to Date.now() / 1000. */
  unixSecond?: number;
  /** Alias for unixSecond for backwards compatibility with callers. */
  unixTimestamp?: number;
  mode?: DeviceTimeSyncModeInput;
  timeoutMs?: number;
};

export type DeviceTimeSyncResult = {
  syncedTimestamp: number;
  applied: boolean;
  mode: DeviceTimeSyncModeName;
};

export type DeviceTimeGetParams = {
  timeoutMs?: number;
};

export type DeviceTimeGetResult = {
  unixSecond: number;
  lastSyncSecond: number;
  hasSynced: boolean;
};

// Strictly increasing uint32 batch_id sequence per physical device / transport path.
// Shared across TotpImport and TotpExport and persisted across Device instance recreation
// (e.g. initSession: true while Node USB preserves firmware's connection generation).
const deviceBatchIdByIdentity = new Map<string, number>();
const deviceBatchIdByInstance = new WeakMap<Device, number>();

function getTotpBatchDeviceKeys(device: Device): string[] {
  const keys: string[] = [];
  const serialNo =
    typeof device.getCurrentSerialNo === 'function' ? device.getCurrentSerialNo() : undefined;
  const deviceId =
    typeof device.getCurrentDeviceId === 'function' ? device.getCurrentDeviceId() : undefined;
  const descriptorPath = device.originalDescriptor?.path;
  const descriptorId = device.originalDescriptor?.id;
  const { mainId } = device;

  if (typeof serialNo === 'string' && serialNo.length > 0) keys.push(`serial:${serialNo}`);
  if (typeof deviceId === 'string' && deviceId.length > 0) keys.push(`device:${deviceId}`);
  if (typeof descriptorPath === 'string' && descriptorPath.length > 0) {
    keys.push(`path:${descriptorPath}`);
  }
  if (typeof descriptorId === 'string' && descriptorId.length > 0) {
    keys.push(`id:${descriptorId}`);
  }
  if (typeof mainId === 'string' && mainId.length > 0) {
    keys.push(`main:${mainId}`);
  }
  return keys;
}

export function allocateTotpBatchId(device: Device): number {
  const keys = getTotpBatchDeviceKeys(device);
  let prev = deviceBatchIdByInstance.get(device) ?? 0;
  for (const key of keys) {
    const existing = deviceBatchIdByIdentity.get(key) ?? 0;
    if (existing > prev) {
      prev = existing;
    }
  }
  const next = prev + 1;
  if (!Number.isInteger(next) || next <= 0 || next > 0xffffffff) {
    throw ERRORS.TypedError(
      HardwareErrorCode.RuntimeError,
      'TOTP batch_id sequence exhausted; reconnect the device before retrying.'
    );
  }
  deviceBatchIdByInstance.set(device, next);
  for (const key of keys) {
    deviceBatchIdByIdentity.set(key, next);
  }
  return next;
}

export function normalizeTimeoutMs(value: number | undefined, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (!Number.isFinite(value) || value < 1000 || value > TOTP_MAX_TIMEOUT_MS) {
    throw ERRORS.TypedError(
      HardwareErrorCode.CallMethodInvalidParameter,
      `Parameter [timeoutMs] must be a finite number between 1000 and ${TOTP_MAX_TIMEOUT_MS}.`
    );
  }
  return Math.floor(value);
}

export function normalizeTotpMaxCount(value?: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : TOTP_MAX_ACCOUNTS_DEFAULT;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function utf8ByteLength(value: string): number {
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(value).length;
  }
  if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
    return Buffer.byteLength(value, 'utf8');
  }
  // Pure JS UTF-16 -> UTF-8 byte-length fallback for unpolyfilled Hermes runtimes.
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function normalizeSecretToHex(secret: string | Uint8Array, fieldName: string): string {
  if (secret instanceof Uint8Array) {
    if (secret.length < TOTP_MIN_SECRET_BYTES || secret.length > TOTP_MAX_SECRET_BYTES) {
      throw ERRORS.TypedError(
        HardwareErrorCode.CallMethodInvalidParameter,
        `Parameter [${fieldName}] length must be between ${TOTP_MIN_SECRET_BYTES} and ${TOTP_MAX_SECRET_BYTES} bytes.`
      );
    }
    return bytesToHex(secret);
  }
  if (typeof secret !== 'string') {
    throw ERRORS.TypedError(
      HardwareErrorCode.CallMethodInvalidParameter,
      `Parameter [${fieldName}] must be a hex string or Uint8Array.`
    );
  }
  const hex = secret.trim().replace(/^0x/i, '').toLowerCase();
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) {
    throw ERRORS.TypedError(
      HardwareErrorCode.CallMethodInvalidParameter,
      `Parameter [${fieldName}] must be a valid hex string.`
    );
  }
  const byteLength = hex.length / 2;
  if (byteLength < TOTP_MIN_SECRET_BYTES || byteLength > TOTP_MAX_SECRET_BYTES) {
    throw ERRORS.TypedError(
      HardwareErrorCode.CallMethodInvalidParameter,
      `Parameter [${fieldName}] length must be between ${TOTP_MIN_SECRET_BYTES} and ${TOTP_MAX_SECRET_BYTES} bytes.`
    );
  }
  return hex;
}

export function normalizeTotpAlgorithm(value?: TotpAlgorithmInput): TotpAlgorithm {
  if (
    value === undefined ||
    value === null ||
    value === 'SHA1' ||
    value === TotpAlgorithm.TotpAlgorithm_Sha1
  ) {
    return TotpAlgorithm.TotpAlgorithm_Sha1;
  }
  if (value === 'SHA256' || value === TotpAlgorithm.TotpAlgorithm_Sha256) {
    return TotpAlgorithm.TotpAlgorithm_Sha256;
  }
  if (value === 'SHA512' || value === TotpAlgorithm.TotpAlgorithm_Sha512) {
    return TotpAlgorithm.TotpAlgorithm_Sha512;
  }
  throw ERRORS.TypedError(
    HardwareErrorCode.CallMethodInvalidParameter,
    `Unsupported TOTP algorithm: ${String(value)}`
  );
}

export function formatTotpAlgorithm(value?: TotpAlgorithm | string): TotpAlgorithmName {
  if (
    value === TotpAlgorithm.TotpAlgorithm_Sha256 ||
    value === 'TotpAlgorithm_Sha256' ||
    value === 'SHA256'
  ) {
    return 'SHA256';
  }
  if (
    value === TotpAlgorithm.TotpAlgorithm_Sha512 ||
    value === 'TotpAlgorithm_Sha512' ||
    value === 'SHA512'
  ) {
    return 'SHA512';
  }
  return 'SHA1';
}

export function normalizeTotpDigits(value?: number): TotpDigitsValue {
  if (value === undefined || value === null || value === 6) {
    return 6;
  }
  if (value === 8) {
    return 8;
  }
  throw ERRORS.TypedError(
    HardwareErrorCode.CallMethodInvalidParameter,
    `Unsupported TOTP digits: ${String(value)}`
  );
}

export function formatTotpDigits(value?: number): TotpDigitsValue {
  return value === 8 ? 8 : 6;
}

export function normalizeTotpPeriod(value?: number): number {
  if (value === undefined || value === null) {
    return TOTP_DEFAULT_PERIOD;
  }
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw ERRORS.TypedError(
      HardwareErrorCode.CallMethodInvalidParameter,
      `Unsupported TOTP period: ${String(value)}`
    );
  }
  return value;
}

export function normalizeDeviceTimeSyncMode(
  mode?: DeviceTimeSyncModeInput
): DeviceTimeSyncModeName {
  if (mode === 'background_silent') {
    return 'background_silent';
  }
  if (mode === undefined || mode === null || mode === 'manual_confirm') {
    return 'manual_confirm';
  }
  throw ERRORS.TypedError(
    HardwareErrorCode.CallMethodInvalidParameter,
    `Unsupported DeviceTimeSync mode: ${String(mode)}`
  );
}

export function normalizeImportAccounts(accounts: TotpAccountImportInput[]): TotpRecord[] {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw ERRORS.TypedError(
      HardwareErrorCode.CallMethodInvalidParameter,
      'Parameter [accounts] must contain at least one TOTP account.'
    );
  }
  if (accounts.length > TOTP_MAX_ACCOUNTS_DEFAULT) {
    throw ERRORS.TypedError(
      HardwareErrorCode.CallMethodInvalidParameter,
      `Parameter [accounts] cannot exceed ${TOTP_MAX_ACCOUNTS_DEFAULT} entries per batch.`
    );
  }
  return accounts.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw ERRORS.TypedError(
        HardwareErrorCode.CallMethodInvalidParameter,
        `Parameter [accounts.${index}] must be an object.`
      );
    }
    const issuer = typeof entry.issuer === 'string' ? entry.issuer.trim() : '';
    const account = typeof entry.account === 'string' ? entry.account.trim() : '';
    if (!account) {
      throw ERRORS.TypedError(
        HardwareErrorCode.CallMethodInvalidParameter,
        `Parameter [accounts.${index}.account] must be a non-empty UTF-8 string.`
      );
    }
    if (utf8ByteLength(account) > TOTP_MAX_LABEL_BYTES || hasControlChars(account)) {
      throw ERRORS.TypedError(
        HardwareErrorCode.CallMethodInvalidParameter,
        `Parameter [accounts.${index}.account] exceeds ${TOTP_MAX_LABEL_BYTES} bytes or contains control characters.`
      );
    }
    if (issuer && (utf8ByteLength(issuer) > TOTP_MAX_LABEL_BYTES || hasControlChars(issuer))) {
      throw ERRORS.TypedError(
        HardwareErrorCode.CallMethodInvalidParameter,
        `Parameter [accounts.${index}.issuer] exceeds ${TOTP_MAX_LABEL_BYTES} bytes or contains control characters.`
      );
    }
    const record: TotpRecord = {
      secret: normalizeSecretToHex(entry.secret, `accounts.${index}.secret`),
      account,
      algorithm: normalizeTotpAlgorithm(entry.algorithm),
      digits: normalizeTotpDigits(entry.digits),
      period_seconds: normalizeTotpPeriod(entry.period),
    };
    if (issuer) {
      record.issuer = issuer;
    }
    return record;
  });
}

export function formatTotpRecord(record: TotpRecord, recordId: number): TotpExportSecretItem {
  return {
    recordId,
    issuer: record.issuer ?? '',
    account: record.account,
    secretHex: record.secret,
    algorithm: formatTotpAlgorithm(record.algorithm),
    digits: formatTotpDigits(record.digits),
    period: record.period_seconds ?? TOTP_DEFAULT_PERIOD,
  };
}

export async function ensureProtocolV2TotpMessagesSupported(
  device: Device,
  methodName: string,
  requiredWireIds: readonly number[]
): Promise<void> {
  const protocolInfo = await device.ensureProtocolV2RuntimeContext();
  for (const wireId of requiredWireIds) {
    if (!supportsProtocolV2Message(protocolInfo, wireId)) {
      throw createDeviceNotSupportMethodError(methodName, device.getCurrentFirmwareType());
    }
  }
}

async function fetchProtocolV2DeviceStatus(device: Device): Promise<DeviceStatus> {
  const message = await requestProtocolV2DeviceStatus({ commands: device.commands });
  device.updateProtocolV2Status(message);
  return message;
}

/**
 * Import and export require the main PIN — an attach-to-PIN session can only view TOTP codes
 * on the device and must re-authenticate with the main PIN before modifying or exporting accounts.
 * Returns true if an unlock/upgrade was performed during this call.
 */
export async function ensureMainPinUnlockedForTotp(
  device: Device,
  methodName: string
): Promise<boolean> {
  const status = await fetchProtocolV2DeviceStatus(device);
  const needsMainPin = status?.unlocked !== true || status?.unlocked_by_attach_to_pin === true;
  if (!needsMainPin) {
    return false;
  }

  await device.unlockDevice(DeviceSessionPinType.Main, {
    source: 'unlock-coordinator',
    reason: status?.unlocked_by_attach_to_pin ? 'attach-pin-upgrade-to-main' : 'device-locked',
    deviceOnly: true,
    method: methodName,
  });

  const postUnlockStatus = await fetchProtocolV2DeviceStatus(device);
  if (postUnlockStatus?.unlocked !== true || postUnlockStatus?.unlocked_by_attach_to_pin === true) {
    throw ERRORS.TypedError(
      HardwareErrorCode.DeviceCheckUnlockTypeError,
      'Main PIN verification is required for Authenticator import/export.',
      {
        subcode: TOTP_ERROR_SUBCODE.MainPinRequired,
      }
    );
  }
  return true;
}

export function createTotpCapacityError(
  kind: 'full' | 'insufficient',
  params: {
    usedCount: number;
    maxCount: number;
    requestedCount: number;
  }
) {
  const remainingCount = Math.max(0, params.maxCount - params.usedCount);
  if (kind === 'full') {
    return ERRORS.TypedError(
      HardwareErrorCode.RuntimeError,
      `Authenticator capacity full (${params.usedCount}/${params.maxCount}).`,
      {
        subcode: TOTP_ERROR_SUBCODE.CapacityFull,
        usedCount: params.usedCount,
        maxCount: params.maxCount,
        remainingCount: 0,
        requestedCount: params.requestedCount,
      }
    );
  }
  return ERRORS.TypedError(
    HardwareErrorCode.RuntimeError,
    `Insufficient Authenticator capacity: requested ${params.requestedCount}, remaining ${remainingCount} (${params.usedCount}/${params.maxCount}).`,
    {
      subcode: TOTP_ERROR_SUBCODE.InsufficientCapacity,
      usedCount: params.usedCount,
      maxCount: params.maxCount,
      remainingCount,
      requestedCount: params.requestedCount,
    }
  );
}
