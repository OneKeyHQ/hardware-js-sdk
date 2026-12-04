import { ERRORS, HardwareErrorCode, createDeviceNotSupportMethodError } from '@onekeyfe/hd-shared';
import {
  DeviceSessionPinType,
  TotpAlgorithm,
  TotpDigits,
  TotpErrorCode,
} from '@onekeyfe/hd-transport';

import {
  requestProtocolV2DeviceStatus,
  supportsProtocolV2Message,
} from '../../protocols/protocol-v2/features';

import type { Device } from '../../device/Device';
import type { DeviceStatus, TotpAccountMetadata, TotpAccountSecret } from '@onekeyfe/hd-transport';

export const TOTP_WIRE_IDS = {
  // Real firmware-pro2 (origin/feat/utc_sync df93eb5b6) Device Control wire IDs:
  DeviceTimeSync: 60470,
  DeviceTimeGet: 60471,
  DeviceTime: 60472,
  // Draft Authenticator TOTP Protocol V2 wire IDs:
  DeviceTotpStatusGet: 61700,
  DeviceTotpStatus: 61701,
  DeviceTotpImport: 61702,
  DeviceTotpImportAck: 61703,
  DeviceTotpExportAuthorize: 61704,
  DeviceTotpExportMetadata: 61705,
  DeviceTotpExportSecrets: 61706,
  DeviceTotpExportSecretsAck: 61707,
  DeviceTotpExportClose: 61708,
} as const;

export const TOTP_MAX_ACCOUNTS_DEFAULT = 50;
export const TOTP_DEFAULT_PERIOD = 30;
export const TOTP_MIN_SECRET_BYTES = 1;
export const TOTP_MAX_SECRET_BYTES = 128;
export const TOTP_DEFAULT_CONFIRM_TIMEOUT_MS = 60_000;
export const TOTP_SILENT_SYNC_TIMEOUT_MS = 10_000;

export type TotpAlgorithmName = 'SHA1' | 'SHA256' | 'SHA512';
export type TotpAlgorithmInput = TotpAlgorithmName | TotpAlgorithm;
export type TotpDigitsValue = 6 | 8;
export type TotpDigitsInput = TotpDigitsValue | TotpDigits;
export type DeviceTimeSyncModeName = 'manual_confirm' | 'background_silent';
export type DeviceTimeSyncModeInput = DeviceTimeSyncModeName;

export type TotpAccountImportInput = {
  issuer: string;
  account: string;
  /** Raw secret bytes or lowercase/uppercase hex string. */
  secret: string | Uint8Array;
  algorithm?: TotpAlgorithmInput;
  digits?: TotpDigitsInput;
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
  timeSynced?: boolean;
  deviceTimestamp?: number;
  lastImportRequestId?: string;
  requiresMainPin?: boolean;
};

export type DeviceTotpImportParams = {
  requestId?: string;
  accounts: TotpAccountImportInput[];
  timeoutMs?: number;
};

export type DeviceTotpImportResult = {
  importedCount: number;
  usedCount: number;
  maxCount: number;
  requestId: string;
  verifiedByStatusFallback?: boolean;
};

export type TotpExportMetadataItem = {
  recordId: number;
  issuer: string;
  account: string;
  algorithm: TotpAlgorithmName;
  digits: TotpDigitsValue;
  period: number;
};

export type DeviceTotpExportAuthorizeParams = {
  timeoutMs?: number;
};

export type DeviceTotpExportAuthorizeResult = {
  sessionId: string;
  expiresInMs: number;
  expiresAt: number;
  accounts: TotpExportMetadataItem[];
};

export type DeviceTotpExportSecretsParams = {
  sessionId: string;
  recordIds: number[];
  timeoutMs?: number;
};

export type TotpExportSecretItem = TotpExportMetadataItem & {
  secretHex: string;
};

export type DeviceTotpExportSecretsResult = {
  sessionId: string;
  accounts: TotpExportSecretItem[];
};

export type DeviceTotpExportCloseParams = {
  sessionId: string;
  timeoutMs?: number;
};

export type DeviceTotpExportCloseResult = {
  closed: true;
};

export type DeviceTimeSyncParams = {
  /** Unix timestamp in UTC seconds (matches firmware-pro2 DeviceTimeSync.unix_second). */
  unixSecond?: number;
  /** Alias for unixSecond for caller ergonomics. */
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

const HEX_REGEX = /^[0-9a-fA-F]+$/;

export function wipeBytes(bytes: Uint8Array | undefined | null): void {
  if (bytes && bytes.length > 0) {
    bytes.fill(0);
  }
}

export function normalizeTimeoutMs(timeoutMs: unknown, fallbackMs: number): number {
  if (timeoutMs === undefined || timeoutMs === null) {
    return fallbackMs;
  }
  const value = typeof timeoutMs === 'number' ? timeoutMs : Number(timeoutMs);
  if (!Number.isFinite(value) || value <= 0) {
    throw ERRORS.TypedError(
      HardwareErrorCode.CallMethodInvalidParameter,
      'Parameter [timeoutMs] must be a positive number.'
    );
  }
  return Math.floor(value);
}

export function normalizeHexString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    throw ERRORS.TypedError(
      HardwareErrorCode.CallMethodInvalidParameter,
      `Parameter [${fieldName}] must be a hex string.`
    );
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length % 2 !== 0 || !HEX_REGEX.test(trimmed)) {
    throw ERRORS.TypedError(
      HardwareErrorCode.CallMethodInvalidParameter,
      `Parameter [${fieldName}] must be a valid non-empty hex string.`
    );
  }
  return trimmed.toLowerCase();
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function normalizeSecretToHex(secret: string | Uint8Array, fieldName: string): string {
  if (secret instanceof Uint8Array) {
    if (secret.byteLength < TOTP_MIN_SECRET_BYTES || secret.byteLength > TOTP_MAX_SECRET_BYTES) {
      throw ERRORS.TypedError(
        HardwareErrorCode.CallMethodInvalidParameter,
        `Parameter [${fieldName}] has unsupported secret length.`
      );
    }
    return bytesToHex(secret);
  }

  const hex = normalizeHexString(secret, fieldName);
  const byteLength = hex.length / 2;
  if (byteLength < TOTP_MIN_SECRET_BYTES || byteLength > TOTP_MAX_SECRET_BYTES) {
    throw ERRORS.TypedError(
      HardwareErrorCode.CallMethodInvalidParameter,
      `Parameter [${fieldName}] has unsupported secret length.`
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

export function normalizeTotpMaxCount(value?: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : TOTP_MAX_ACCOUNTS_DEFAULT;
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

export function normalizeTotpDigits(value?: TotpDigitsInput): TotpDigits {
  if (value === undefined || value === null || value === 6 || value === TotpDigits.TotpDigits_Six) {
    return TotpDigits.TotpDigits_Six;
  }
  if (value === 8 || value === TotpDigits.TotpDigits_Eight) {
    return TotpDigits.TotpDigits_Eight;
  }
  throw ERRORS.TypedError(
    HardwareErrorCode.CallMethodInvalidParameter,
    `Unsupported TOTP digits: ${String(value)}`
  );
}

export function formatTotpDigits(value?: TotpDigits | string): TotpDigitsValue {
  if (value === TotpDigits.TotpDigits_Eight || value === 'TotpDigits_Eight') return 8;
  return 6;
}

export function normalizeTotpPeriod(value?: number): number {
  if (value === undefined || value === null) {
    return TOTP_DEFAULT_PERIOD;
  }
  if (!Number.isInteger(value) || value <= 0 || value > 3600) {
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

export function normalizeImportAccounts(accounts: TotpAccountImportInput[]): TotpAccountSecret[] {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw ERRORS.TypedError(
      HardwareErrorCode.CallMethodInvalidParameter,
      'Parameter [accounts] must contain at least one TOTP account.'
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
    if (!issuer && !account) {
      throw ERRORS.TypedError(
        HardwareErrorCode.CallMethodInvalidParameter,
        `Parameter [accounts.${index}] must include an issuer or account name.`
      );
    }
    return {
      issuer,
      account,
      secret: normalizeSecretToHex(entry.secret, `accounts.${index}.secret`),
      algorithm: normalizeTotpAlgorithm(entry.algorithm),
      digits: normalizeTotpDigits(entry.digits),
      period: normalizeTotpPeriod(entry.period),
    };
  });
}

export function formatTotpMetadataItem(item: TotpAccountMetadata): TotpExportMetadataItem {
  return {
    recordId: item.record_id,
    issuer: item.issuer,
    account: item.account,
    algorithm: formatTotpAlgorithm(item.algorithm),
    digits: formatTotpDigits(item.digits),
    period: item.period ?? TOTP_DEFAULT_PERIOD,
  };
}

export function formatTotpSecretItem(
  item: TotpAccountSecret,
  fallbackRecordId = 0
): TotpExportSecretItem {
  return {
    recordId: item.record_id ?? fallbackRecordId,
    issuer: item.issuer,
    account: item.account,
    secretHex: item.secret,
    algorithm: formatTotpAlgorithm(item.algorithm),
    digits: formatTotpDigits(item.digits),
    period: item.period ?? TOTP_DEFAULT_PERIOD,
  };
}

export function generateTotpRequestId(): string {
  const bytes = new Uint8Array(16);
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return `totp-${bytesToHex(bytes)}`;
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
        subcode: TotpErrorCode.TotpError_MainPinRequired,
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
        subcode: TotpErrorCode.TotpError_CapacityFull,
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
      subcode: TotpErrorCode.TotpError_InsufficientCapacity,
      usedCount: params.usedCount,
      maxCount: params.maxCount,
      remainingCount,
      requestedCount: params.requestedCount,
    }
  );
}

export function isRecoverableLostAckError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code =
    (error as { errorCode?: number; code?: number }).errorCode ??
    (error as { errorCode?: number; code?: number }).code;
  if (
    code === HardwareErrorCode.PollingTimeout ||
    code === HardwareErrorCode.BleDeviceDisconnected ||
    code === HardwareErrorCode.BridgeTimeoutError
  ) {
    return true;
  }
  const message =
    typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message.toLowerCase()
      : '';
  return (
    message.includes('timeout') || message.includes('timed out') || message.includes('disconnected')
  );
}
