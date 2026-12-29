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
  private explicitUnixSecond?: number;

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

    const rawTimestamp = this.payload?.unixSecond ?? this.payload?.unixTimestamp;
    if (rawTimestamp !== undefined) {
      // The public API accepts seconds. Reject accidental millisecond inputs before scaling.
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
      this.explicitUnixSecond = rawTimestamp;
    } else {
      this.explicitUnixSecond = undefined;
    }

    const defaultTimeout =
      this.syncModeName === 'background_silent'
        ? TOTP_SILENT_SYNC_TIMEOUT_MS
        : TOTP_DEFAULT_CONFIRM_TIMEOUT_MS;

    this.params = {
      unixSecond: this.explicitUnixSecond,
      unixTimestamp: this.explicitUnixSecond,
      mode: this.syncModeName,
      timeoutMs: normalizeTimeoutMs(this.payload?.timeoutMs, defaultTimeout),
    };
  }

  async run(): Promise<DeviceTimeSyncResult> {
    await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [
      TOTP_WIRE_IDS.DeviceTimeSync,
    ]);

    // Sample at transmission time to preserve millisecond precision after BLE pairing.
    const unixMillisecond =
      this.explicitUnixSecond === undefined ? Date.now() : this.explicitUnixSecond * 1000;

    // Real firmware-pro2 (origin/feat/utc_sync) replies with Success on DeviceTimeSync (60470).
    await this.device.commands.typedCall(
      'DeviceTimeSync',
      'Success',
      {
        unix_millisecond: unixMillisecond,
      },
      {
        timeoutMs: this.params.timeoutMs,
        signal: this.abortSignal,
        dropWhenBusy: this.syncModeName === 'background_silent',
      }
    );

    return {
      syncedTimestamp: Math.floor(unixMillisecond / 1000),
      applied: true,
      mode: this.syncModeName,
    };
  }
}
