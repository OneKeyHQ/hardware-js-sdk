import { ERRORS, HardwareErrorCode } from '@onekeyfe/hd-shared';

import { BaseMethod } from '../BaseMethod';
import {
  TOTP_SILENT_SYNC_TIMEOUT_MS,
  TOTP_WIRE_IDS,
  ensureProtocolV2TotpMessagesSupported,
  normalizeTimeoutMs,
} from './totpHelpers';

import type { DeviceTimeGetParams, DeviceTimeGetResult } from './totpHelpers';

export default class DeviceTimeGet extends BaseMethod<DeviceTimeGetParams> {
  getSupportedProtocols() {
    return ['V2'] as const;
  }

  init() {
    this.unlockPolicy = 'none';
    this.useDevicePassphraseState = false;
    this.skipForceUpdateCheck = true;
    this.protocolV2UiMode = 'none';
    this.params = {
      timeoutMs: normalizeTimeoutMs(this.payload?.timeoutMs, TOTP_SILENT_SYNC_TIMEOUT_MS),
    };
  }

  async run(): Promise<DeviceTimeGetResult> {
    await ensureProtocolV2TotpMessagesSupported(this.device, this.name, [
      TOTP_WIRE_IDS.DeviceTimeGet,
    ]);

    // Real firmware-pro2 (origin/feat/utc_sync) replies with DeviceTime (60472).
    const { message } = await this.device.commands.typedCall(
      'DeviceTimeGet',
      'DeviceTime',
      {},
      { timeoutMs: this.params.timeoutMs }
    );

    const unixMillisecond = Number(message.unix_millisecond);
    const lastSyncMillisecond = Number(message.last_sync_millisecond);
    if (
      !Number.isSafeInteger(unixMillisecond) ||
      unixMillisecond < 0 ||
      !Number.isSafeInteger(lastSyncMillisecond) ||
      lastSyncMillisecond < 0
    ) {
      throw ERRORS.TypedError(
        HardwareErrorCode.ResponseUnexpectTypeError,
        'Invalid DeviceTime timestamps returned by device.'
      );
    }

    return {
      unixSecond: Math.floor(unixMillisecond / 1000),
      lastSyncSecond: Math.floor(lastSyncMillisecond / 1000),
      hasSynced: lastSyncMillisecond > 0,
    };
  }
}
