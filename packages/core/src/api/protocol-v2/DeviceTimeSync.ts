import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import { BaseMethod } from '../BaseMethod';
import {
  TOTP_DEFAULT_CONFIRM_TIMEOUT_MS,
  TOTP_SILENT_SYNC_TIMEOUT_MS,
  TOTP_WIRE_IDS,
  ensureProtocolV2TotpMessagesSupported,
  normalizeDeviceTimeSyncMode,
  normalizeTimeoutMs,
} from './totpHelpers';

import type {
  DeviceTimeSyncModeName,
  DeviceTimeSyncParams,
  DeviceTimeSyncResult,
} from './totpHelpers';

export default class DeviceTimeSync extends BaseMethod<DeviceTimeSyncParams> {
  private unixSecond = 0;

  private syncModeName!: DeviceTimeSyncModeName;

  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    this.unlockPolicy = 'none';
    this.useDevicePassphraseState = false;
    this.skipForceUpdateCheck = true;
    // Real firmware-pro2 (feat/utc_sync) + bluetooth-firmware-pro2 (813d46155) apply
    // DeviceTimeSync immediately on the BLE coprocessor RTC and reply with Success
    // without prompting for on-device button confirmation.
    this.protocolV2UiMode = 'none';

    this.syncModeName = normalizeDeviceTimeSyncMode(this.payload?.mode);

    const rawTimestamp =
      this.payload?.unixSecond ?? this.payload?.unixTimestamp ?? Math.floor(Date.now() / 1000);
    // Reject non-integers, non-positive values, and accidental millisecond timestamps
    // (13 digits, >= 1e11) which would pass BLE's UINT64_MAX/1000 bound and corrupt RTC year.
    if (
      typeof rawTimestamp !== 'number' ||
      !Number.isSafeInteger(rawTimestamp) ||
      rawTimestamp <= 0 ||
      rawTimestamp >= 1e11
    ) {
      throw ERRORS.TypedError(
        HardwareErrorCode.CallMethodInvalidParameter,
        'Parameter [unixSecond] must be a positive Unix timestamp in seconds (not milliseconds).'
      );
    }
    this.unixSecond = rawTimestamp;

    const defaultTimeout =
      this.syncModeName === 'background_silent'
        ? TOTP_SILENT_SYNC_TIMEOUT_MS
        : TOTP_DEFAULT_CONFIRM_TIMEOUT_MS;

    this.params = {
      unixSecond: this.unixSecond,
      unixTimestamp: this.unixSecond,
      mode: this.syncModeName,
      timeoutMs: normalizeTimeoutMs(this.payload?.timeoutMs, defaultTimeout),
    };
  }

  async run(): Promise<DeviceTimeSyncResult> {
    await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [
      TOTP_WIRE_IDS.DeviceTimeSync,
    ]);

    // Real firmware-pro2 (origin/feat/utc_sync) replies with Success on DeviceTimeSync (60470).
    await this.device.commands.typedCall(
      'DeviceTimeSync',
      'Success',
      {
        unix_second: this.unixSecond,
      },
      { timeoutMs: this.params.timeoutMs }
    );

    return {
      syncedTimestamp: this.unixSecond,
      applied: true,
      mode: this.syncModeName,
    };
  }
}
