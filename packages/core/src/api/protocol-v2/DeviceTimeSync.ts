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

    this.syncModeName = normalizeDeviceTimeSyncMode(this.payload?.mode);

    if (this.syncModeName === 'background_silent') {
      this.protocolV2UiMode = 'none';
    } else {
      this.protocolV2UiInteraction = {
        request: 'button',
        source: 'method-lifecycle',
        reason: 'device-management',
        completion: 'operation-completed',
        deviceOnly: true,
        operation: this.name,
      };
    }

    const rawTimestamp =
      this.payload?.unixSecond ?? this.payload?.unixTimestamp ?? Math.floor(Date.now() / 1000);
    if (
      typeof rawTimestamp !== 'number' ||
      !Number.isSafeInteger(rawTimestamp) ||
      rawTimestamp <= 0
    ) {
      throw ERRORS.TypedError(
        HardwareErrorCode.CallMethodInvalidParameter,
        'Parameter [unixSecond] must be a positive Unix timestamp in seconds.'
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
